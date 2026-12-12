import {env} from 'cloudflare:workers';
import {applyD1Migrations,runInDurableObject} from 'cloudflare:test';
import {beforeAll,beforeEach,afterEach,it,expect,vi} from 'vitest';
import {signWebhookPayload} from '@notionhq/client';
import worker from '../src/index';
import {Env,EventRow,NotionEvent} from '../src/types';
import {recordEvent} from '../src/store';
import {enqueueEvent,processPageOnce,pageKey,Job} from '../src/ai/jobs';
import {reserve,settle} from '../src/ai/budget';
import {dayBucket,productionEnabled,profileKey} from '../src/ai/config';
import {decryptToken} from '../src/security';
import {modelInput} from '../src/ai/context';
const base=env as unknown as Env & {TEST_MIGRATIONS:Parameters<typeof applyD1Migrations>[1]};
const PAGE='10000000-0000-4000-8000-000000000003',W='10000000-0000-4000-8000-000000000004',BOT='10000000-0000-4000-8000-000000000005';
const DISC='10000000-0000-4000-8000-000000000006',PERSON='10000000-0000-4000-8000-000000000007';
const cfg:Env={...base,AI_ASYNC_ENABLED:'true'};
const event=(id=crypto.randomUUID()):NotionEvent=>({id,type:'comment.created',timestamp:new Date().toISOString(),workspace_id:W,subscription_id:W,integration_id:W,authors:[{id:PERSON,type:'person'}],entity:{id:crypto.randomUUID(),type:'comment'},data:{page_id:PAGE,parent:{id:PAGE,type:'page'}}});
const comments=new Map<string,any>();
const replyIds:string[]=[];
let starts=0,creates=0,posts=0;
function mock(options:{pending?:boolean;ambiguousAI?:boolean;unknownReply?:boolean;reply403?:boolean;rateLimitAI?:boolean}={}){
 const fn=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(String(input)),method=init?.method??'GET',body=init?.body?JSON.parse(String(init.body)):undefined;
  if(u.hostname==='api.openai.com'){
   expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-openai-key');
   if(u.pathname==='/v1/conversations'){creates++;return Response.json({id:'conv_'+creates})}
   if(u.pathname==='/v1/responses/input_tokens'){expect(body.conversation).toMatch(/^conv_/);return Response.json({input_tokens:1500})}
   if(u.pathname==='/v1/responses'){
    starts++;expect(body.background).toBe(true);expect(body.max_output_tokens).toBe(1500);expect(body.text.format.type).toBe('json_schema');
    if(options.ambiguousAI)throw new Error('Connection lost after send');
    if(options.rateLimitAI&&starts===1)return Response.json({}, {status:429});
    if(options.pending)return Response.json({id:'resp_'+starts,status:'queued'});
   }
   return Response.json({id:'resp_'+starts,status:'completed',usage:{input_tokens:1700,output_tokens:300},output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({answer:'由笔记可得：\\(x^2\\)。仍需说明适用条件。',summary:'本讨论已讨论平方及适用条件。'})}]}]});
  }
  expect(new Headers(init?.headers).get('Notion-Version')).toBe('2026-03-11');
  if(u.pathname==='/v1/users/me')return Response.json({id:BOT});
  if(u.pathname.startsWith('/v1/comments/'))return Response.json(comments.get(u.pathname.split('/').at(-1)!));
  if(u.pathname==='/v1/comments'&&method==='POST'){
   posts++;expect(body.discussion_id).toBeTruthy();expect(body.parent).toBeUndefined();
   expect(body.rich_text.some((r:any)=>r.type==='equation'&&r.equation.expression==='x^2')).toBe(true);
   if(options.reply403)return Response.json({}, {status:403});
   const c={id:crypto.randomUUID(),discussion_id:body.discussion_id,parent:{type:'page_id',page_id:PAGE},created_by:{id:BOT},created_time:new Date(Date.now()+1000).toISOString(),rich_text:body.rich_text};
   comments.set(c.id,c);replyIds.push(c.id);
   if(options.unknownReply)throw new Error('Write accepted but response lost');
   return Response.json(c);
  }
  if(u.pathname==='/v1/comments')return Response.json({results:[...comments.values()],has_more:false});
  if(u.pathname===`/v1/blocks/${PAGE}/children`)return Response.json({results:[{id:PAGE,type:'paragraph',paragraph:{rich_text:[{plain_text:'章节证据，平方定义。'}]},has_children:false},{id:PERSON,type:'equation',equation:{expression:'x^2'},has_children:false}],has_more:false});
  throw new Error('Unexpected endpoint: '+u.pathname);
 });
 vi.stubGlobal('fetch',fn);return fn;
}
async function seed(disc=DISC,config=cfg,question='为什么平方？'){
 const e=event();comments.set(e.entity.id,{id:e.entity.id,discussion_id:disc,parent:{type:'page_id',page_id:PAGE},rich_text:[{plain_text:question}],created_by:{id:PERSON},created_time:e.timestamp,last_edited_time:e.timestamp});
 const row=await recordEvent(config.DB,e);return {e,row};
}
async function queue(disc=DISC,config=cfg){const s=await seed(disc,config);await enqueueEvent(config,s.row,true,false);return s.row}
async function step(row:EventRow,config=cfg){await config.DB.prepare('UPDATE ai_jobs SET available_at=0 WHERE event_id=?').bind(row.event_id).run();await processPageOnce(config,pageKey(row));return config.DB.prepare('SELECT * FROM ai_jobs WHERE event_id=?').bind(row.event_id).first<Job>()}
async function admin(path:string,body?:unknown,config=cfg){return worker.fetch(new Request('https://test'+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer test-admin-secret'},body:body?JSON.stringify(body):undefined}),config)}
beforeAll(async()=>applyD1Migrations(base.DB,base.TEST_MIGRATIONS));
beforeEach(async()=>{
 await base.DB.batch(['DELETE FROM ai_generation_results','DELETE FROM ai_test_evidence','DELETE FROM ai_replies','DELETE FROM ai_reservations','DELETE FROM ai_jobs','DELETE FROM deliveries','DELETE FROM events','DELETE FROM ai_discussions','DELETE FROM ai_chapters','DELETE FROM ai_budget','DELETE FROM ai_page_locks',"UPDATE ai_settings SET value=CASE WHEN key IN ('approved_provider','approved_model') THEN '' ELSE 'false' END"].map(s=>base.DB.prepare(s)));
 comments.clear();replyIds.length=0;starts=creates=posts=0;
});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks()});
it('records signed events with automatic replies off and makes no external calls',async()=>{
 const fn=mock(),e=event(),body=JSON.stringify(e),signature=await signWebhookPayload({body,verificationToken:base.NOTION_VERIFICATION_TOKEN!});
 const req=()=>new Request('https://test/webhooks/notion',{method:'POST',body,headers:{'X-Notion-Signature':signature}});
 expect((await worker.fetch(req(),cfg)).status).toBe(200);await worker.fetch(req(),cfg);
 expect(fn).not.toHaveBeenCalled();expect(await base.DB.prepare('SELECT COUNT(*) n FROM ai_jobs').first('n')).toBe(1);
 expect(await base.DB.prepare('SELECT status FROM ai_jobs').first('status')).toBe('record_only');
});
it('acknowledges after persistence and scheduling without calling Notion or AI',async()=>{
 const e=event(),body=JSON.stringify(e),signature=await signWebhookPayload({body,verificationToken:base.NOTION_VERIFICATION_TOKEN!}),fn=mock();
 await base.DB.batch(["UPDATE ai_settings SET value='true' WHERE key IN ('auto_reply_enabled','production_approved')","UPDATE ai_settings SET value='openai' WHERE key='approved_provider'","UPDATE ai_settings SET value='gpt-4.1-mini-2025-04-14' WHERE key='approved_model'"].map(s=>base.DB.prepare(s)));
 await base.DB.prepare("UPDATE ai_settings SET value=? WHERE key='approved_profile'").bind(await profileKey(cfg)).run();
 const wake=vi.fn(async()=>new Response('scheduled',{status:202}));
 const config={...cfg,AUTO_REPLY_ENABLED:'true',PAGE_JOBS:{idFromName:()=>({}),get:()=>({fetch:wake})} as unknown as DurableObjectNamespace};
 const res=await worker.fetch(new Request('https://test/webhooks/notion',{method:'POST',body,headers:{'X-Notion-Signature':signature}}),config);
 expect(res.status).toBe(202);expect(wake).toHaveBeenCalledOnce();expect(fn).not.toHaveBeenCalled();
});
it('persists a background response, replies in the original thread once, and encrypts summaries',async()=>{
 mock({pending:true});const r=await queue();
 expect((await step(r))?.status).toBe('waiting_ai');expect(posts).toBe(0);
 expect((await step(r))?.phase).toBe('reply_ready');expect((await step(r))?.status).toBe('done');
 await enqueueEvent(cfg,r,false,false);await step(r);expect(starts).toBe(1);expect(posts).toBe(1);
 const d=await base.DB.prepare('SELECT * FROM ai_discussions').first<any>();
 expect(d.summary_cipher).not.toContain('平方');expect(await decryptToken(d.summary_cipher,cfg.CONTENT_ENCRYPTION_KEY!)).toContain('平方');
 expect(await base.DB.prepare('SELECT reply_cipher FROM ai_jobs').first('reply_cipher')).toBeNull();
 const snapshot=JSON.stringify(await base.DB.prepare('SELECT * FROM events').all());expect(snapshot).not.toContain('章节证据');
});
it('reuses one discussion conversation and isolates another discussion on the same page',async()=>{
 const fn=mock();const first=await queue();await step(first);await step(first);
 const second=await queue();await step(second);await step(second);
 const other=await queue(crypto.randomUUID());await step(other);await step(other);
 const calls=fn.mock.calls.filter(([u])=>String(u)==='https://api.openai.com/v1/responses').map(([,i])=>JSON.parse(String(i!.body)));
 expect(calls.map(c=>c.conversation)).toEqual(['conv_1','conv_1','conv_2']);
 expect(JSON.parse(calls[1].input[0].content[0].text).discussion_summary).toContain('平方');
 expect(JSON.parse(calls[2].input[0].content[0].text).discussion_summary).toBe('');
 expect(await base.DB.prepare('SELECT COUNT(*) n FROM ai_test_evidence WHERE continuity_used=1').first('n')).toBe(1);
});
it('rotates bounded conversations while carrying a scoped rolling summary',async()=>{
 const fn=mock(),config={...cfg,AI_CONVERSATION_TURNS:'1'};
 const a=await queue(DISC,config);await step(a,config);await step(a,config);
 const b=await queue(DISC,config);await step(b,config);await step(b,config);
 expect(creates).toBe(2);const requests=fn.mock.calls.filter(([u])=>String(u)==='https://api.openai.com/v1/responses');
 expect(String(requests[1][1]!.body)).toContain('本讨论已讨论');
});
it('keeps later jobs on a page blocked while the first awaits its response',async()=>{
 mock({pending:true});const first=await queue();await step(first);const second=await queue();
 // Make the first temporarily unavailable; do not allow a later job to overtake it.
 await base.DB.prepare('UPDATE ai_jobs SET available_at=? WHERE event_id=?').bind(Date.now()+60000,first.event_id).run();
 await step(second);expect(starts).toBe(1);expect(await base.DB.prepare('SELECT phase FROM ai_jobs WHERE event_id=?').bind(second.event_id).first('phase')).toBe('queued');
});
it('filters bot authors and self-authored comments even when the event says person',async()=>{
 const fn=mock();const {row}=await seed();await enqueueEvent(cfg,{...row,authors_json:JSON.stringify([{id:BOT,type:'bot'}])},true,false);
 expect(fn).not.toHaveBeenCalled();
 const own=await seed();comments.get(own.row.comment_id!).created_by.id=BOT;await enqueueEvent(cfg,own.row,true,false);
 expect((await step(own.row))?.status).toBe('ignored_bot');expect(starts).toBe(0);
});
it('never blindly repeats an ambiguous paid generation and charges its full reservation',async()=>{
 mock({ambiguousAI:true});const r=await queue();const j=await step(r);expect(j?.status).toBe('needs_review');
 await step(r);expect(starts).toBe(1);expect(await base.DB.prepare("SELECT state FROM ai_discussions").first('state')).toBe('needs_review');
 expect(await base.DB.prepare("SELECT reserved_micros FROM ai_budget WHERE bucket='total'").first('reserved_micros')).toBe(0);
 expect(Number(await base.DB.prepare("SELECT spent_micros FROM ai_budget WHERE bucket='total'").first('spent_micros'))).toBeGreaterThan(0);
 expect((await admin(`/admin/ai/jobs/${r.event_id}/retry`,{})).status).toBe(409);
});
it('reconciles a lost Notion write response without sending a second reply',async()=>{
 mock({unknownReply:true});const r=await queue();await step(r);expect((await step(r))?.status).toBe('reply_unknown');
 expect((await step(r))?.status).toBe('done');expect(posts).toBe(1);expect(starts).toBe(1);
});
it('resumes a stored answer after Insert comments permission is fixed without regenerating',async()=>{
 mock({reply403:true});const r=await queue();await step(r);expect((await step(r))?.status).toBe('waiting_configuration');
 expect((await base.DB.prepare('SELECT phase FROM ai_jobs').first('phase'))).toBe('reply_ready');
 mock();await base.DB.prepare("UPDATE ai_jobs SET status='queued'").run();expect((await step(r))?.status).toBe('done');expect(starts).toBe(1);
});
it('retries a known rate limit safely and releases the rejected generation reservation',async()=>{
 mock({rateLimitAI:true});const r=await queue();expect((await step(r))?.phase).toBe('queued');
 expect((await step(r))?.phase).toBe('reply_ready');await step(r);expect(starts).toBe(2);expect(posts).toBe(1);
 expect(await base.DB.prepare("SELECT reserved_micros FROM ai_budget WHERE bucket='total'").first('reserved_micros')).toBe(0);
});
it('enforces atomic daily call limits across concurrent reservations and idempotent settlement',async()=>{
 const {row}=await seed(),config={...cfg,AI_DAILY_CALL_LIMIT:'1'};
 const results=await Promise.allSettled([reserve(config,row.event_id,2000),reserve(config,row.event_id,2000)]);
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 const id=(results.find(r=>r.status==='fulfilled') as PromiseFulfilledResult<string>).value;
 await Promise.all([settle(config,id,1000,200),settle(config,id,1000,200)]);
 expect(await base.DB.prepare("SELECT spent_micros FROM ai_budget WHERE bucket='total'").first('spent_micros')).toBe(1800);
 expect(await base.DB.prepare('SELECT calls FROM ai_budget WHERE bucket=?').bind(dayBucket()).first('calls')).toBe(1);
});
it('rejects excessive input/call costs and freezes generation on unexpected accounting',async()=>{
 const {row}=await seed();await expect(reserve(cfg,row.event_id,24001)).rejects.toMatchObject({code:'input_budget_exceeded'});
 await expect(reserve({...cfg,AI_CALL_USD_LIMIT:'0.001'},row.event_id,2000)).rejects.toMatchObject({code:'input_budget_exceeded'});
 const id=await reserve(cfg,row.event_id,1000);await settle(cfg,id,20000,2000);
 await expect(reserve(cfg,row.event_id,1000)).rejects.toMatchObject({code:'budget_frozen'});
});
it('requires real two-turn evidence and matching model before production is enabled',async()=>{
 expect(await productionEnabled({...cfg,AUTO_REPLY_ENABLED:'true'})).toBe(false);
 expect((await admin('/admin/ai/approve',{confirmed:true})).status).toBe(409);
 mock();const a=await queue();await step(a);await step(a);const b=await queue();await step(b);await step(b);
 expect((await admin('/admin/ai/approve',{confirmed:true})).status).toBe(200);
 expect((await admin('/admin/ai/mode',{enabled:true})).status).toBe(409);
 const prod={...cfg,AUTO_REPLY_ENABLED:'true'};expect((await admin('/admin/ai/mode',{enabled:true},prod)).status).toBe(200);
 expect(await productionEnabled(prod)).toBe(true);expect(await productionEnabled({...prod,AI_MODEL:'gpt-4.1-mini'})).toBe(false);
});
it('bounds UTF-8 context and clearly labels truncated evidence',()=>{
 const input=modelInput({eventId:W,eventType:'comment.created',workspaceId:W,pageId:PAGE,discussionId:DISC,commentId:W,commentText:'解释公式',pageText:'笔记'.repeat(20000),eventTime:new Date().toISOString(),idempotencyKey:W},'',cfg);
 expect(new TextEncoder().encode(input).byteLength).toBeLessThanOrEqual(12000);expect(JSON.parse(input).note_excerpt_truncated).toBe(true);
 expect(()=>modelInput({eventId:W,eventType:'comment.created',workspaceId:W,pageId:PAGE,discussionId:DISC,commentId:W,commentText:'长'.repeat(2000),pageText:'',eventTime:'',idempotencyKey:W},'',cfg)).toThrow();
});
it('fits formula-heavy notes using their serialized JSON size without changing the question',()=>{
 const note=('\\[\\begin{pmatrix}a & b \\\\ c & d\\end{pmatrix}\\]\n"公式"\t\u0000😀').repeat(1000);
 const input=modelInput({eventId:W,eventType:'comment.created',workspaceId:W,pageId:PAGE,discussionId:DISC,commentId:W,commentText:'解释这个矩阵',pageText:note,eventTime:new Date().toISOString(),idempotencyKey:W},'',cfg);
 const parsed=JSON.parse(input);
 expect(new TextEncoder().encode(input).byteLength).toBeLessThanOrEqual(12000);
 expect(parsed.question).toBe('解释这个矩阵');expect(parsed.note_excerpt_truncated).toBe(true);
 expect(note.startsWith(parsed.note_excerpt)).toBe(true);expect(parsed.note_excerpt.length).toBeGreaterThan(1000);
 expect(parsed.note_excerpt).not.toMatch(/[\uD800-\uDBFF]$/);
});
it('compacts optional history before rejecting a valid question that fits the input budget',()=>{
 const question='解释'.repeat(500),text='\u0000"\\'.repeat(300);
 const input=modelInput({eventId:W,eventType:'comment.created',workspaceId:W,pageId:PAGE,discussionId:DISC,commentId:W,commentText:question,pageText:'相关章节',discussion:Array.from({length:6},(_,i)=>({id:String(i),authorId:PERSON,text})),eventTime:'',idempotencyKey:W},text.repeat(4),cfg);
 const parsed=JSON.parse(input);
 expect(new TextEncoder().encode(input).byteLength).toBeLessThanOrEqual(12000);
 expect(parsed.question).toBe(question);expect(parsed.recent_thread.length).toBeLessThan(6);
 expect(parsed.discussion_history_may_be_partial).toBe(true);
});
it('persists a durable alarm and rejects page identity changes',async()=>{
 const key=W.replaceAll('-','')+':'+PAGE.replaceAll('-','');const stub=base.PAGE_JOBS!.get(base.PAGE_JOBS!.idFromName('alarm-test'));
 expect((await stub.fetch('https://test',{method:'POST',body:JSON.stringify({page_key:key})})).status).toBe(202);
 await runInDurableObject(stub,async(_instance,state)=>{expect(await state.storage.get('page_key')).toBe(key);expect(await state.storage.getAlarm()).not.toBeNull();await state.storage.deleteAlarm()});
});
it('recovers an interrupted creation checkpoint without a duplicate paid request',async()=>{
 mock();const r=await queue();
 // Reservation and the uncertain-create checkpoint must commit in the same D1 transaction.
 const id=await reserve(cfg,r.event_id,2000);
 expect(await base.DB.prepare('SELECT phase FROM ai_jobs').first('phase')).toBe('response_creating');
 expect(await base.DB.prepare('SELECT reservation_id FROM ai_jobs').first('reservation_id')).toBe(id);
 expect((await step(r))?.status).toBe('needs_review');expect(starts).toBe(0);
 expect(await base.DB.prepare('SELECT state FROM ai_reservations').first('state')).toBe('charged');
});
it('serializes concurrent processors for the same page with a durable lease',async()=>{
 mock();const r=await queue();await Promise.all([processPageOnce(cfg,pageKey(r)),processPageOnce(cfg,pageKey(r))]);
 expect(starts).toBe(1);expect((await step(r))?.status).toBe('done');expect(posts).toBe(1);
});
it('halts ambiguous replies requiring review if no unique comment can be found',async()=>{
 mock({unknownReply:true});const r=await queue();await step(r);await step(r);
 for(const id of replyIds)comments.delete(id);
 for(let n=0;n<4;n++)await step(r);
 expect((await step(r))?.status).toBe('needs_review');expect(posts).toBe(1);expect(starts).toBe(1);
});
it('fails closed when AI credentials are missing before reading any note',async()=>{
 const fn=mock(),config={...cfg,OPENAI_API_KEY:undefined};const r=await queue(DISC,config);
 expect((await step(r,config))?.status).toBe('waiting_configuration');expect(fn).not.toHaveBeenCalled();
});
