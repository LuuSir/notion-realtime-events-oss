import {verifyWebhookSignature} from '@notionhq/client';
import {Env,EventRow,isEvent,SUPPORTED} from './types';
import {readBody,secureEqual} from './security';
import {adminBootstrap,captureVerification} from './bootstrap';
import {processEvent,recordEvent} from './store';
import {enqueueEvent} from './ai/jobs';
import {aiAdmin} from './ai/admin';
import {runtimeEnv} from './ai/runtime';
import {dashboardAsset} from './dashboard/serve';
import {selectionCallback} from './selection/admin';
export {PageQueue} from './page-queue';
export {NotionMcpAuth} from './selection/auth';
const json=(body:unknown,status=200,headers:Record<string,string>={})=>Response.json(body,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers}});
async function admin(request:Request,env:Env):Promise<Response> {
  if (!env.ADMIN_TOKEN) return json({error:'admin_not_configured'},503);
  const auth=request.headers.get('Authorization');
  if (!auth?.startsWith('Bearer ') || !await secureEqual(env.ADMIN_TOKEN,auth.slice(7))) return json({error:'unauthorized'},401,{'WWW-Authenticate':'Bearer'});
  const url=new URL(request.url);
  const origin=request.headers.get('Origin');
  if(request.method==='POST'&&origin&&origin!==url.origin)return json({error:'cross_origin_admin_request'},403);
  if(url.pathname.startsWith('/admin/ai/'))return await aiAdmin(request,url.pathname==='/admin/ai/config'?env:await runtimeEnv(env),env);
  if (url.pathname.startsWith('/admin/bootstrap')) return adminBootstrap(request,env);
  if (url.pathname==='/admin/events' && request.method==='GET') {
    const limit=Math.min(100,Math.max(1,parseInt(url.searchParams.get('limit')??'25',10)||25));
    const before=url.searchParams.get('before');const status=url.searchParams.get('status');
    const clauses:string[]=[];const params:unknown[]=[];
    if (before) {clauses.push('rowid < ?');params.push(parseInt(before,10)||0)}
    if (status) {clauses.push('status = ?');params.push(status)}
    const rows=await env.DB.prepare(`SELECT rowid AS cursor,event_id,event_type,workspace_id,entity_id,timestamp,received_at,status,error_code,error_message,page_id,comment_id,discussion_id,attempts,delivery_count,completed_at FROM events ${clauses.length?'WHERE '+clauses.join(' AND '):''} ORDER BY rowid DESC LIMIT ?`).bind(...params,limit).all();
    const last=rows.results.at(-1) as {cursor?:number}|undefined;
    return json({events:rows.results,next_cursor:rows.results.length===limit?last?.cursor:null});
  }
  const match=url.pathname.match(/^\/admin\/events\/([a-f0-9-]{36})\/retry$/i);
  if (match && request.method==='POST') {
    const row=await env.DB.prepare('SELECT * FROM events WHERE event_id=?').bind(match[1]).first<EventRow>();
    if (!row) return json({error:'not_found'},404);
    if(env.AI_ASYNC_ENABLED==='true')return json({error:'use_admin_ai_jobs_retry'},409);
    if (row.status==='processing' && (row.lease_until??0)>Date.now()) return json({error:'processing'},409);
    if (row.status==='processed' || row.status.startsWith('ignored_')) return json({error:'event_is_terminal'},409);
    await env.DB.prepare("UPDATE events SET status='received',next_retry_at=NULL WHERE event_id=? AND (status!='processing' OR lease_until<?)").bind(row.event_id,Date.now()).run();
    row.status='received';row.next_retry_at=null;
    const result=await processEvent(row,env);return json(result,result.retry?503:200,result.retry?{'Retry-After':String(result.retryAfter??5)}:{});
  }
  return json({error:'not_found'},404);
}
export default {
  async fetch(request:Request,env:Env):Promise<Response> {
    try {
      const url=new URL(request.url);
      const dashboard=dashboardAsset(request);if(dashboard)return dashboard;
      if(url.pathname==='/notion/mcp/callback')return await selectionCallback(request,env);
      if (url.pathname==='/health' && request.method==='GET') {
        await env.DB.prepare('SELECT 1').first();
        return json({ok:true,service:'notion-realtime-events',mode:env.NOTION_VERIFICATION_TOKEN&&env.NOTION_TOKEN?'configured':'setup_required'});
      }
      if (url.pathname.startsWith('/admin/')) return await admin(request,env);
      if (url.pathname!=='/webhooks/notion') return json({error:'not_found'},404);
      if (request.method!=='POST') return json({error:'method_not_allowed'},405,{Allow:'POST'});
      const raw=await readBody(request);
      // Bootstrap has no Notion signature. It is only accepted within a protected nonce window.
      if (!env.NOTION_VERIFICATION_TOKEN) {
        let initial:unknown;
        try {initial=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:false}).decode(raw))} catch{return json({error:'invalid_json'},400)}
        if (initial && typeof initial==='object' && 'verification_token' in initial) return await captureVerification(request,env,initial);
        if (!request.headers.get('X-Notion-Signature')) return json({error:'invalid_signature'},401);
        return json({error:'verification_key_not_configured'},503);
      }
      if (!await verifyWebhookSignature({body:raw,signature:request.headers.get('X-Notion-Signature'),verificationToken:env.NOTION_VERIFICATION_TOKEN})) return json({error:'invalid_signature'},401);
      let body:unknown;
      try {body=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:false}).decode(raw))} catch{return json({error:'invalid_json'},400)}
      if (!isEvent(body)) return json({error:'invalid_event'},400);
      if (SUPPORTED.has(body.type) && ((body.type.startsWith('comment.') && (body.entity.type!=='comment'||!body.data?.page_id||!/^[a-f0-9-]{36}$/i.test(body.data.page_id))) || (body.type==='page.content_updated'&&body.entity.type!=='page'))) return json({error:'invalid_event_entity'},400);
      const row=await recordEvent(env.DB,body);
      if(env.AI_ASYNC_ENABLED==='true'){
        const result=await enqueueEvent(await runtimeEnv(env),row);
        return json({event_id:body.id,...result},result.status==='queued'?202:200);
      }
      const result=await processEvent(row,env);
      return json({event_id:body.id,...result},result.retry?503:200,result.retry?{'Retry-After':String(result.retryAfter??5)}:{});
    } catch(error) {
      if (error instanceof RangeError) return json({error:'body_too_large'},413);
      console.error(JSON.stringify({event:'request_failed',kind:error instanceof Error?error.name:'unknown'}));
      return json({error:'service_unavailable'},503);
    }
  },
};
