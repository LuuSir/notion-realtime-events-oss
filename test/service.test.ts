import {env} from 'cloudflare:workers';
import {applyD1Migrations} from 'cloudflare:test';
import {beforeAll,beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {signWebhookPayload} from '@notionhq/client';
import worker from '../src/index';
import {Env,NotionEvent} from '../src/types';
const base=env as unknown as Env & {TEST_MIGRATIONS:Parameters<typeof applyD1Migrations>[1]};
const PAGE='10000000-0000-4000-8000-000000000003';
const COMMENT='10000000-0000-4000-8000-000000000008';
const PERSON='10000000-0000-4000-8000-000000000007';
const BOT='10000000-0000-4000-8000-000000000005';
const DISCUSSION='10000000-0000-4000-8000-000000000006';
const makeEvent=(overrides:Partial<NotionEvent>={}):NotionEvent=>({id:crypto.randomUUID(),type:'comment.created',timestamp:'2026-10-15T06:00:00.000Z',workspace_id:'10000000-0000-4000-8000-000000000004',subscription_id:'10000000-0000-4000-8000-000000000009',integration_id:'10000000-0000-4000-8000-000000000010',authors:[{id:PERSON,type:'person'}],entity:{id:COMMENT,type:'comment'},data:{page_id:PAGE,parent:{id:PAGE,type:'page'}},...overrides});
const call=(path:string,method='GET',body?:string,custom:Partial<Env>={},headers:Record<string,string>={})=>worker.fetch(new Request('https://worker.test'+path,{method,body,headers}),{...base,...custom});
const admin=(path:string,method='GET',body?:string,custom:Partial<Env>={})=>call(path,method,body,custom,{Authorization:'Bearer test-admin-secret'});
async function signed(body:string,custom:Partial<Env>={}) {
  const signature=await signWebhookPayload({body,verificationToken:base.NOTION_VERIFICATION_TOKEN!});
  return call('/webhooks/notion','POST',body,custom,{'X-Notion-Signature':signature});
}
const comment={id:COMMENT,discussion_id:DISCUSSION,parent:{type:'page_id',page_id:PAGE},rich_text:[{plain_text:'A private question'}],created_by:{id:PERSON},created_time:'2026-10-15T05:00:00Z',last_edited_time:'2026-10-15T05:00:00Z'};
function notionMock(options:{denied?:boolean;otherDb?:boolean;bot?:boolean;httpFails?:boolean}={}) {
  let httpCalls=0;
  const mock=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(String(input));
    if (url.hostname==='target.example') {
      httpCalls++; expect(new Headers(init?.headers).get('Idempotency-Key')).toBeTruthy();
      return new Response('',{status:options.httpFails&&httpCalls===1?503:200});
    }
    if(options.denied)return Response.json({code:'restricted_resource'},{status:403});
    if(url.pathname===`/v1/comments/${COMMENT}`)return Response.json({...comment,created_by:{id:options.bot?BOT:PERSON}});
    if(url.pathname==='/v1/users/me')return Response.json({id:BOT});
    if(url.pathname==='/v1/comments')return Response.json({results:[comment],has_more:false,next_cursor:null});
    if(url.pathname===`/v1/pages/${PAGE}`)return Response.json({id:PAGE,parent:options.otherDb?{type:'database_id',database_id:'10000000-0000-4000-8000-000000000011'}:{type:'data_source_id',data_source_id:DISCUSSION}});
    if(url.pathname===`/v1/data_sources/${DISCUSSION}`)return Response.json({parent:{type:'database_id',database_id:'10000000-0000-4000-8000-000000000001'}});
    if(url.pathname===`/v1/blocks/${PAGE}/children`)return Response.json({results:[{id:BOT,type:'paragraph',paragraph:{rich_text:[{plain_text:'Private note body'}]},has_children:false}],has_more:!url.searchParams.has('start_cursor'),next_cursor:url.searchParams.has('start_cursor')?null:'next'});
    throw new Error('Unexpected URL: '+url.pathname);
  });
  vi.stubGlobal('fetch',mock);return mock;
}
beforeAll(async()=>{await applyD1Migrations(base.DB,base.TEST_MIGRATIONS)});
beforeEach(async()=>{
  await base.DB.batch(['DELETE FROM deliveries','DELETE FROM events','DELETE FROM resource_state',"UPDATE bootstrap SET closed=1,nonce_hash=NULL,encrypted_token=NULL,expires_at=0"].map(sql=>base.DB.prepare(sql)));
});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks()});
describe('Webhook trust boundary',()=>{
  it('authenticates the admin endpoint and keeps health minimal',async()=>{
    expect((await call('/admin/events')).status).toBe(401);
    expect((await call('/admin/events','GET',undefined,{}, {Authorization:'Bearer wrong'})).status).toBe(401);
    expect((await admin('/admin/events')).status).toBe(200);
    expect(Object.keys(await (await call('/health')).json())).toEqual(['ok','service','mode']);
  });
  it('verifies original bytes including whitespace and unicode; rejects missing/tampered signatures',async()=>{
    const event=makeEvent({type:'unsupported.test'});
    const raw=JSON.stringify({...event,note:'测试'},null,2);
    const sig=await signWebhookPayload({body:raw,verificationToken:base.NOTION_VERIFICATION_TOKEN!});
    expect((await signed(raw)).status).toBe(200);
    expect((await call('/webhooks/notion','POST',raw)).status).toBe(401);
    expect((await call('/webhooks/notion','POST',raw+' ',{}, {'X-Notion-Signature':sig})).status).toBe(401);
    expect((await signed('{')).status).toBe(400);
    expect((await call('/webhooks/notion','POST','x'.repeat(262145))).status).toBe(413);
  });
  it('never accepts production events without a verification key',async()=>{
    expect((await signed(JSON.stringify(makeEvent()),{NOTION_VERIFICATION_TOKEN:undefined})).status).toBe(503);
    expect(await base.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(0);
  });
});
describe('Protected first verification',()=>{
  const setup={NOTION_VERIFICATION_TOKEN:undefined};
  it('requires admin + nonce, encrypts the token, rejects replacement, closes the read endpoint',async()=>{
    expect((await call('/webhooks/notion','POST',JSON.stringify({verification_token:'secret_bootstrap_token'}),setup)).status).toBe(403);
    const opened=await (await admin('/admin/bootstrap/open','POST',undefined,setup)).json<{delivery_url:string}>();
    const path=new URL(opened.delivery_url).pathname+new URL(opened.delivery_url).search;
    const capture=await call(path,'POST',JSON.stringify({verification_token:'secret_bootstrap_token'}),setup);
    expect(capture.status).toBe(200);expect(await capture.text()).not.toContain('secret_bootstrap_token');
    expect(await base.DB.prepare('SELECT encrypted_token FROM bootstrap').first('encrypted_token')).not.toContain('secret_bootstrap_token');
    expect((await call(path,'POST',JSON.stringify({verification_token:'secret_replacement_token'}),setup)).status).toBe(409);
    expect((await call('/admin/bootstrap','GET',undefined,setup)).status).toBe(401);
    expect(await (await admin('/admin/bootstrap','GET',undefined,setup)).json()).toEqual({verification_token:'secret_bootstrap_token'});
    await admin('/admin/bootstrap/close','POST',undefined,setup);
    expect((await admin('/admin/bootstrap','GET',undefined,setup)).status).toBe(410);
    expect(await base.DB.prepare('SELECT encrypted_token FROM bootstrap').first('encrypted_token')).toBeNull();
    expect((await admin('/admin/bootstrap/open','POST')).status).toBe(410);
  });
  it('rejects an expired verification window',async()=>{
    const opened=await (await admin('/admin/bootstrap/open','POST',undefined,setup)).json<{delivery_url:string}>();
    await base.DB.prepare('UPDATE bootstrap SET expires_at=0').run();
    const u=new URL(opened.delivery_url);
    expect((await call(u.pathname+u.search,'POST',JSON.stringify({verification_token:'secret_expired_token'}),setup)).status).toBe(403);
  });
});
describe('D1 deduplication and official context APIs',()=>{
  it('reads comment/thread/page pagination, dispatches once, and stores no note text',async()=>{
    const mock=notionMock();const event=makeEvent();
    expect((await signed(JSON.stringify(event))).status).toBe(200);
    const first=mock.mock.calls.length;
    expect(await (await signed(JSON.stringify(event))).json()).toMatchObject({status:'processed'});
    expect(mock.mock.calls.length).toBe(first);
    const record=await base.DB.prepare('SELECT * FROM events').first();
    expect(record).toMatchObject({comment_id:COMMENT,discussion_id:DISCUSSION,status:'processed',delivery_count:2});
    expect(JSON.stringify(record)).not.toContain('Private');
    expect(await base.DB.prepare('SELECT COUNT(*) n FROM deliveries').first('n')).toBe(1);
    expect(mock.mock.calls.some(([url])=>String(url).includes('start_cursor=next'))).toBe(true);
  });
  it('handles concurrent duplicate deliveries without a second dispatch',async()=>{
    notionMock();const raw=JSON.stringify(makeEvent());
    await Promise.all([signed(raw),signed(raw)]);
    expect(await base.DB.prepare('SELECT COUNT(*) n FROM events').first('n')).toBe(1);
    expect(await base.DB.prepare('SELECT COUNT(*) n FROM deliveries').first('n')).toBe(1);
  });
  it('ignores out-of-order events for an entity after a newer event completed',async()=>{
    notionMock();await signed(JSON.stringify(makeEvent({timestamp:'2026-10-15T07:00:00Z'})));
    const result=await signed(JSON.stringify(makeEvent({timestamp:'2026-10-15T06:00:00Z'})));
    expect(await result.json()).toMatchObject({status:'ignored_stale'});
    expect(await base.DB.prepare('SELECT COUNT(*) n FROM deliveries').first('n')).toBe(1);
  });
  it('filters by database membership without scanning workspace contents',async()=>{
    notionMock();const config={ALLOWED_PAGE_IDS:'',ALLOWED_DATABASE_IDS:'10000000-0000-4000-8000-000000000001'};
    expect(await (await signed(JSON.stringify(makeEvent()),config)).json()).toMatchObject({status:'processed'});
    notionMock({otherDb:true});
    expect(await (await signed(JSON.stringify(makeEvent()),config)).json()).toMatchObject({status:'ignored_scope'});
  });
  it('supports page.content_updated and suppresses bot-authored comments',async()=>{
    notionMock();
    const pageEvent=makeEvent({type:'page.content_updated',entity:{id:PAGE,type:'page'},data:{}});
    expect(await (await signed(JSON.stringify(pageEvent))).json()).toMatchObject({status:'processed'});
    expect(await (await signed(JSON.stringify(makeEvent({authors:[{id:BOT,type:'bot'}]})))).json()).toMatchObject({status:'ignored_bot'});
    notionMock({bot:true});
    expect(await (await signed(JSON.stringify(makeEvent()))).json()).toMatchObject({status:'ignored_bot'});
  });
  it('reads the actual target comment for comment.updated',async()=>{
    const mock=notionMock();
    const result=await signed(JSON.stringify(makeEvent({type:'comment.updated'})));
    expect(await result.json()).toMatchObject({status:'processed'});
    expect(mock.mock.calls.some(([url])=>String(url).endsWith(`/comments/${COMMENT}`))).toBe(true);
  });
  it('reclaims an expired processing lease after an interrupted invocation',async()=>{
    notionMock();const event=makeEvent();
    await signed(JSON.stringify(event));
    await base.DB.prepare("UPDATE events SET status='processing',lease_token='lost',lease_until=0,completed_at=NULL").run();
    await base.DB.prepare("UPDATE resource_state SET lease_token='lost',lease_until=0,last_event_ms=0").run();
    await base.DB.prepare('DELETE FROM deliveries').run();
    expect(await (await signed(JSON.stringify(event))).json()).toMatchObject({status:'processed'});
    expect(await base.DB.prepare('SELECT attempts FROM events').first('attempts')).toBe(2);
    expect(await base.DB.prepare('SELECT COUNT(*) n FROM deliveries').first('n')).toBe(1);
  });
  it('records permission errors explicitly and returns retriable 503 for rate limits',async()=>{
    notionMock({denied:true});await signed(JSON.stringify(makeEvent()));
    expect(await base.DB.prepare('SELECT status,error_code FROM events').first()).toMatchObject({status:'failed',error_code:'notion_403'});
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({}, {status:429,headers:{'Retry-After':'10'}})));
    const response=await signed(JSON.stringify(makeEvent()));
    expect(response.status).toBe(503);expect(response.headers.get('Retry-After')).toBe('10');
  });
  it('retries the HTTP adapter with a stable idempotency key and does not repeat successful adapters',async()=>{
    const mock=notionMock({httpFails:true});const event=makeEvent();
    const config={TRIGGER_ADAPTERS:'log,http',HTTP_FORWARD_URL:'https://target.example/events',HTTP_FORWARD_TOKEN:'private-forward-token'};
    expect((await signed(JSON.stringify(event),config)).status).toBe(503);
    const retry=await admin(`/admin/events/${event.id}/retry`,'POST',undefined,config);
    expect(retry.status).toBe(200);
    expect(await base.DB.prepare('SELECT COUNT(*) n FROM deliveries').first('n')).toBe(2);
    const forwarded=mock.mock.calls.filter(([url])=>String(url).includes('target.example'));
    expect(forwarded.length).toBe(2);
    expect(new Headers(forwarded[0][1]?.headers).get('Idempotency-Key')).toBe(new Headers(forwarded[1][1]?.headers).get('Idempotency-Key'));
  });
});
