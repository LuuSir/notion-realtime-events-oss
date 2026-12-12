import {Env, EventRow, NotionEvent, SUPPORTED, ServiceError, idKey} from './types';
import {buildContext} from './notion';
import {adapters} from './adapters';

export async function recordEvent(db: D1Database, event: NotionEvent): Promise<EventRow> {
  const isComment = event.type.startsWith('comment.');
  const pageId = isComment ? event.data?.page_id : event.entity.type === 'page' ? event.entity.id : undefined;
  const validId = (id?: string) => id && /^[a-f0-9-]{36}$/i.test(id) ? id : null;
  await db.prepare(`INSERT INTO events(event_id,event_type,workspace_id,entity_id,entity_type,timestamp,occurred_at_ms,received_at,page_id,comment_id,subscription_id,integration_id,authors_json,parent_id,parent_type)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id) DO UPDATE SET delivery_count=delivery_count+1`)
    .bind(event.id,event.type,event.workspace_id,event.entity.id,event.entity.type,event.timestamp,Date.parse(event.timestamp),new Date().toISOString(),validId(pageId),isComment?event.entity.id:null,event.subscription_id,event.integration_id,JSON.stringify(event.authors),validId(event.data?.parent?.id),event.data?.parent?.type??null).run();
  return (await db.prepare('SELECT * FROM events WHERE event_id=?').bind(event.id).first<EventRow>())!;
}
export async function setStatus(db: D1Database, id: string, status: string, code: string | null = null, message: string | null = null, lease?: string) {
  await db.prepare(`UPDATE events SET status=?,error_code=?,error_message=?,lease_token=NULL,lease_until=NULL,completed_at=? WHERE event_id=? ${lease ? 'AND lease_token=?' : ''}`)
    .bind(...[status,code,message,new Date().toISOString(),id,...(lease?[lease]:[])]).run();
}
const terminal = new Set(['processed','ignored_type','ignored_bot','ignored_scope','ignored_stale','failed']);

/** Run before acknowledging delivery. A retryable failure remains retryable by Notion or admin. */
export async function processEvent(row: EventRow, env: Env): Promise<{status:string;retry?:boolean;retryAfter?:number}> {
  const db = env.DB;
  if (terminal.has(row.status)) return {status:row.status};
  const now = Date.now(); const lease = crypto.randomUUID();
  if (row.next_retry_at && row.next_retry_at > now) return {status:row.status,retry:true,retryAfter:Math.ceil((row.next_retry_at-now)/1000)};
  const claim = await db.prepare(`UPDATE events SET status='processing',lease_token=?,lease_until=?,attempts=attempts+1,error_code=NULL,error_message=NULL
    WHERE event_id=? AND (status IN ('received','retryable_error','blocked_configuration') OR (status='processing' AND lease_until<?))`)
    .bind(lease,now+90000,row.event_id,now).run();
  if (!claim.meta.changes) return {status:'processing',retry:true,retryAfter:5};
  const key = `${row.workspace_id}:${row.entity_type}:${idKey(row.entity_id)}`;
  let locked = false;
  try {
    if (!SUPPORTED.has(row.event_type)) {await setStatus(db,row.event_id,'ignored_type',null,null,lease);return {status:'ignored_type'}}
    const acquired = await db.prepare(`INSERT INTO resource_state(resource_key,lease_token,lease_until) VALUES(?,?,?)
      ON CONFLICT(resource_key) DO UPDATE SET
        lease_token = excluded.lease_token,
        lease_until = excluded.lease_until
      WHERE resource_state.lease_until < ?`)
      .bind(key,lease,now+90000,now).run();
    if (!acquired.meta.changes) throw new ServiceError('resource_busy','Another event for this entity is being processed',true,5);
    locked = true;
    const state = await db.prepare('SELECT last_event_ms FROM resource_state WHERE resource_key=?').bind(key).first<{last_event_ms:number}>();
    if (state && row.occurred_at_ms < state.last_event_ms) {
      await setStatus(db,row.event_id,'ignored_stale',null,'A newer event for this entity was already processed',lease);
      return {status:'ignored_stale'};
    }
    const context = await buildContext(row,env);
    if (typeof context === 'string') {
      const status = context === 'bot' ? 'ignored_bot' : 'ignored_scope';
      await setStatus(db,row.event_id,status,null,null,lease);return {status};
    }
    await db.prepare('UPDATE events SET page_id=?,comment_id=?,discussion_id=? WHERE event_id=? AND lease_token=?')
      .bind(context.pageId,context.commentId??null,context.discussionId??null,row.event_id,lease).run();
    for (const adapter of adapters(env)) {
      const delivered = await db.prepare('SELECT 1 FROM deliveries WHERE event_id=? AND adapter=?').bind(row.event_id,adapter.name).first();
      if (delivered) continue;
      await adapter.trigger(context);
      await db.prepare('INSERT OR IGNORE INTO deliveries(event_id,adapter,delivered_at) VALUES(?,?,?)').bind(row.event_id,adapter.name,new Date().toISOString()).run();
    }
    await db.batch([
      db.prepare('UPDATE resource_state SET last_event_ms=MAX(last_event_ms,?) WHERE resource_key=? AND lease_token=?').bind(row.occurred_at_ms,key,lease),
      db.prepare("UPDATE events SET status='processed',lease_token=NULL,lease_until=NULL,error_message=NULL,error_code=NULL,next_retry_at=NULL,completed_at=? WHERE event_id=? AND lease_token=?").bind(new Date().toISOString(),row.event_id,lease),
    ]);
    return {status:'processed'};
  } catch (error) {
    const e = error instanceof ServiceError ? error : new ServiceError('processing_internal','Processing failed; retry is safe using the same event ID',true,5);
    const status = e.retryable ? (e.code.includes('configured') || e.code.startsWith('missing_') ? 'blocked_configuration' : 'retryable_error') : 'failed';
    await db.prepare('UPDATE events SET status=?,error_code=?,error_message=?,lease_token=NULL,lease_until=NULL,next_retry_at=? WHERE event_id=? AND lease_token=?')
      .bind(status,e.code,e.message,e.retryable ? Date.now()+Math.max(1,e.retryAfter)*1000:null,row.event_id,lease).run();
    console.warn(JSON.stringify({event:'processing_error',event_id:row.event_id,code:e.code,retryable:e.retryable}));
    return {status,retry:e.retryable,retryAfter:Math.max(1,e.retryAfter)};
  } finally {
    if (locked) await db.prepare('UPDATE resource_state SET lease_token=NULL,lease_until=0 WHERE resource_key=? AND lease_token=?').bind(key,lease).run();
  }
}
