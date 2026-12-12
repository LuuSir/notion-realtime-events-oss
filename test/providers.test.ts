import {env} from 'cloudflare:workers';
import {applyD1Migrations} from 'cloudflare:test';
import {beforeAll,beforeEach,afterEach,it,expect,vi} from 'vitest';
import {Env,NotionEvent} from '../src/types';
import {provider} from '../src/ai/provider';
import {CompatibleProvider} from '../src/ai/compatible';
import {aiConfig,profileKey} from '../src/ai/config';
import {recordEvent} from '../src/store';
import {enqueueEvent,processPageOnce,pageKey,Job} from '../src/ai/jobs';
import {reserve,settle} from '../src/ai/budget';
import worker from '../src/index';
const base=env as unknown as Env & {TEST_MIGRATIONS:Parameters<typeof applyD1Migrations>[1]};
const config:Env={...base,AI_PROVIDER:'compatible',AI_BASE_URL:'http://gateway.example:8080/v1/',AI_MODEL:'custom-model',AI_API_KEY:'private-compat-key',AI_INPUT_USD_PER_MILLION:'1',AI_OUTPUT_USD_PER_MILLION:'4',AI_API_PROTOCOL:'chat_completions'};
const answer=JSON.stringify({answer:'从定义可得结果。',summary:'本讨论采用定义进行推导。'});
const usage={prompt_tokens:1000,completion_tokens:200};
const payload=(id='chat_1')=>({id,choices:[{finish_reason:'stop',message:{content:answer}}],usage});
beforeAll(async()=>applyD1Migrations(base.DB,base.TEST_MIGRATIONS));
beforeEach(async()=>{
 await base.DB.batch(['DELETE FROM ai_generation_results','DELETE FROM ai_test_evidence','DELETE FROM ai_replies','DELETE FROM ai_reservations','DELETE FROM ai_jobs','DELETE FROM deliveries','DELETE FROM events','DELETE FROM ai_discussions','DELETE FROM ai_chapters','DELETE FROM ai_budget','DELETE FROM ai_page_locks',"UPDATE ai_settings SET value=CASE WHEN key IN ('approved_provider','approved_model','approved_profile') THEN '' ELSE 'false' END"].map(s=>base.DB.prepare(s)));
});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks()});
it('uses only the compatible credential and honors the base URL, JSON mode and output cap',async()=>{
 const fn=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  expect(String(url)).toBe('http://gateway.example:8080/v1/chat/completions');
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer private-compat-key');
  expect(JSON.stringify(init)).not.toContain('test-openai-key');expect(init?.redirect).toBe('manual');
  const body=JSON.parse(String(init?.body));expect(body).toMatchObject({model:'custom-model',max_completion_tokens:1500,stream:false,response_format:{type:'json_object'}});
  expect(body.conversation).toBeUndefined();return Response.json(payload());
 });vi.stubGlobal('fetch',fn);
 const p=provider(config),conversation=await p.createConversation({pageId:'one',discussionId:'thread'});
 expect(conversation).toMatch(/^local_/);expect(await p.countInput(conversation,'当前问题')).toBe(24000);
 expect(await p.start(conversation,'当前问题','event')).toMatchObject({status:'completed',inputTokens:1000,outputTokens:200,answer:'从定义可得结果。'});
 expect(fn).toHaveBeenCalledOnce();
});
it('supports Responses without requiring Conversations, background, token-counter or retrieval endpoints',async()=>{
 const fn=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  expect(String(url)).toBe('http://gateway.example:8080/v1/responses');const b=JSON.parse(String(init?.body));
  expect(b).toMatchObject({store:false,max_output_tokens:1500,text:{format:{type:'json_object'}}});expect(b.background).toBeUndefined();expect(b.conversation).toBeUndefined();
  return Response.json({id:'resp_compat',status:'completed',usage:{input_tokens:1200,output_tokens:200},output:[{type:'message',content:[{type:'output_text',text:answer}]}]});
 });vi.stubGlobal('fetch',fn);
 const p=provider({...config,AI_API_PROTOCOL:'responses'});expect((await p.start('local_thread','问题','event')).status).toBe('completed');
 expect(fn).toHaveBeenCalledOnce();
});
it('uses Anthropic Messages headers and accounts for both kinds of cache input tokens',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  expect(String(url)).toBe('http://gateway.example:8080/v1/messages');const h=new Headers(init?.headers);expect(h.get('x-api-key')).toBe('private-compat-key');expect(h.get('anthropic-version')).toBe('2023-06-01');expect(h.has('Authorization')).toBe(false);
  const b=JSON.parse(String(init?.body));expect(b.max_tokens).toBe(1500);expect(b.system).toContain('大学课程');
  return Response.json({id:'msg_compat',stop_reason:'end_turn',content:[{type:'text',text:'```json\n'+answer+'\n```'}],usage:{input_tokens:100,cache_read_input_tokens:500,cache_creation_input_tokens:200,output_tokens:150}});
 }));
 expect(await provider({...config,AI_API_PROTOCOL:'anthropic_messages'}).start('local_thread','问题','event')).toMatchObject({status:'completed',inputTokens:800,outputTokens:150});
});
it('uses official DeepSeek HTTPS, its own key, max_tokens and high thinking by default',async()=>{
 const deep={...config,AI_PROVIDER:'deepseek',AI_MODEL:undefined,DEEPSEEK_API_KEY:'deep-key',DEEPSEEK_THINKING:undefined,DEEPSEEK_REASONING_EFFORT:undefined};
 vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  expect(String(url)).toBe('https://api.deepseek.com/v1/chat/completions');expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer deep-key');
  expect(JSON.parse(String(init?.body))).toMatchObject({model:'deepseek-flash',max_tokens:1500,thinking:{type:'enabled'},reasoning_effort:'high'});return Response.json(payload());
 }));expect((await provider(deep).start('local_thread','问题','event')).status).toBe('completed');
});
it('supports disabling DeepSeek thinking and binds effective reasoning settings to its acceptance profile',async()=>{
 const deep={...config,AI_PROVIDER:'deepseek',AI_MODEL:undefined,DEEPSEEK_API_KEY:'deep-key',DEEPSEEK_THINKING:undefined,DEEPSEEK_REASONING_EFFORT:undefined};
 vi.stubGlobal('fetch',vi.fn(async(_url:RequestInfo|URL,init?:RequestInit)=>{
  const body=JSON.parse(String(init?.body));expect(body.thinking).toEqual({type:'disabled'});expect(body.reasoning_effort).toBeUndefined();return Response.json(payload());
 }));
 await provider({...deep,DEEPSEEK_THINKING:'disabled'}).start('local','问题','event');
 expect(await profileKey(deep)).not.toBe(await profileKey({...deep,DEEPSEEK_THINKING:'disabled'}));
 expect(await profileKey(deep)).not.toBe(await profileKey({...deep,DEEPSEEK_REASONING_EFFORT:'max'}));
 expect(await profileKey(config)).toBe(await profileKey({...config,DEEPSEEK_THINKING:'enabled',DEEPSEEK_REASONING_EFFORT:'high'}));
 expect(()=>aiConfig({...deep,DEEPSEEK_REASONING_EFFORT:'typo'})).toThrow();
});
it('does not treat refusal, truncated JSON or a missing answer as a successful reply',async()=>{
 for(const data of [ {...payload(),choices:[{finish_reason:'length',message:{content:answer}}]}, {...payload(),choices:[{finish_reason:'stop',message:{content:'{"answer":"partial'}}]}, {...payload(),choices:[{finish_reason:'stop',message:{content:'null'}}]}]){
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json(data)));const result=await provider(config).start('local_thread','问题','event');expect(result.status).not.toBe('completed');expect(result.outputTokens).toBe(200);
 }
});
it('marks timeouts and 5xx as ambiguous but preserves known 429 rejections for safe retry',async()=>{
 vi.stubGlobal('fetch',vi.fn(async()=>{throw new Error('timeout')}));await expect(provider(config).start('local','question','event')).rejects.toMatchObject({ambiguous:true});
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({}, {status:503})));await expect(provider(config).start('local','question','event')).rejects.toMatchObject({ambiguous:true});
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({}, {status:429})));await expect(provider(config).start('local','question','event')).rejects.toMatchObject({ambiguous:false,retryable:true});
});
it('requires explicit prices, rejects credential-bearing URLs and bounds compatible inputs',async()=>{
 expect(()=>aiConfig({...config,AI_INPUT_USD_PER_MILLION:undefined})).toThrow();
 expect(()=>aiConfig({...config,AI_BASE_URL:'https://key@api.example/v1'})).toThrow();
 expect(()=>aiConfig({...config,AI_BASE_URL:'https://api.example/v1?api_key=secret'})).toThrow();
 await expect(provider(config).countInput('local','x'.repeat(12001))).rejects.toMatchObject({code:'input_budget_exceeded'});
 expect(await profileKey(config)).not.toBe(await profileKey({...config,AI_API_PROTOCOL:'responses'}));
 expect(await profileKey(config)).not.toBe(await profileKey({...config,AI_BASE_URL:'https://other.example/v1'}));
});
it('only discovers models through the admin-authenticated, configured endpoint',async()=>{
 const fn=vi.fn(async()=>Response.json({data:[{id:'model-one'},{id:'model-two'}]}));vi.stubGlobal('fetch',fn);
 expect((await worker.fetch(new Request('https://test/admin/ai/models?provider=compatible'),config)).status).toBe(401);expect(fn).not.toHaveBeenCalled();
 const result=await worker.fetch(new Request('https://test/admin/ai/models?provider=compatible',{headers:{Authorization:'Bearer test-admin-secret'}}),config);
 expect(await result.json()).toMatchObject({models:['model-one','model-two']});
});
const PAGE='10000000-0000-4000-8000-000000000003',W='10000000-0000-4000-8000-000000000004',BOT='10000000-0000-4000-8000-000000000005',DISC='10000000-0000-4000-8000-000000000006';
async function seed(){const id=crypto.randomUUID(),e:NotionEvent={id:crypto.randomUUID(),type:'comment.created',timestamp:new Date().toISOString(),workspace_id:W,subscription_id:W,integration_id:W,authors:[{id:W,type:'person'}],entity:{id,type:'comment'},data:{page_id:PAGE}};return recordEvent(base.DB,e)}
it('stops a queued job when endpoint/protocol changes, before any external request',async()=>{
 const r=await seed();await enqueueEvent(config,r,true,false);const fn=vi.fn();vi.stubGlobal('fetch',fn);
 await processPageOnce({...config,AI_API_PROTOCOL:'responses'},pageKey(r));expect(fn).not.toHaveBeenCalled();
 expect(await base.DB.prepare('SELECT status,error_code FROM ai_jobs').first()).toMatchObject({status:'waiting_configuration',error_code:'provider_config_changed'});
});
it('settles a reservation using its pinned rates even if configuration changes',async()=>{
 const r=await seed(),id=await reserve(config,r.event_id,2000);await settle({...config,AI_INPUT_USD_PER_MILLION:'100',AI_OUTPUT_USD_PER_MILLION:'100'},id,1000,200);
 expect(await base.DB.prepare("SELECT spent_micros FROM ai_budget WHERE bucket='total'").first('spent_micros')).toBe(1800);
});
it('preserves per-discussion summaries across two compatible replies and never regenerates a duplicate',async()=>{
 let starts=0,posts=0;const inputs:string[]=[];const comments=new Map<string,any>();
 vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(String(url));
  if(u.hostname==='gateway.example'){starts++;const b=JSON.parse(String(init?.body));inputs.push(b.messages[1].content);return Response.json(payload('chat_'+starts))}
  if(u.pathname==='/v1/users/me')return Response.json({id:BOT});
  if(u.pathname.startsWith('/v1/comments/'))return Response.json(comments.get(u.pathname.split('/').at(-1)!));
  if(u.pathname==='/v1/comments'&&init?.method==='POST'){posts++;const b=JSON.parse(String(init.body));expect(b.discussion_id).toBe(DISC);return Response.json({id:crypto.randomUUID(),discussion_id:DISC})}
  if(u.pathname==='/v1/comments')return Response.json({results:[...comments.values()],has_more:false});
  if(u.pathname===`/v1/blocks/${PAGE}/children`)return Response.json({results:[],has_more:false});
  throw new Error('unexpected path');
 }));
 for(let n=0;n<2;n++){
  const row=await seed();comments.set(row.comment_id!,{id:row.comment_id,discussion_id:DISC,parent:{type:'page_id',page_id:PAGE},rich_text:[{plain_text:n?'沿用上次定义，举例':'解释定义'}],created_by:{id:W},created_time:new Date().toISOString()});
  await enqueueEvent(config,row,true,false);await processPageOnce(config,pageKey(row));await processPageOnce(config,pageKey(row));
  expect(await base.DB.prepare('SELECT status FROM ai_jobs WHERE event_id=?').bind(row.event_id).first('status')).toBe('done');
  await enqueueEvent(config,row,false,false);await processPageOnce(config,pageKey(row));
 }
 expect(starts).toBe(2);expect(posts).toBe(2);expect(JSON.parse(inputs[0]).discussion_summary).toBe('');expect(JSON.parse(inputs[1]).discussion_summary).toContain('采用定义');
 expect(await base.DB.prepare('SELECT COUNT(*) n FROM ai_discussions').first('n')).toBe(1);
});
it('does not approve a second endpoint using evidence from a different profile',async()=>{
 const profile=await profileKey(config);const r=await seed(),r2=await seed();
 for(const row of [r,r2])await base.DB.prepare('INSERT INTO ai_test_evidence(event_id,page_id,discussion_id,conversation_id,generation,continuity_used,reply_comment_id,provider,model,created_at,profile_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)').bind(row.event_id,PAGE,DISC,'local_1',1,1,crypto.randomUUID(),'compatible','custom-model',Date.now(),profile).run();
 const next={...config,AI_BASE_URL:'https://new.example/v1'};
 const res=await worker.fetch(new Request('https://test/admin/ai/approve',{method:'POST',headers:{Authorization:'Bearer test-admin-secret'},body:JSON.stringify({confirmed:true})}),next);expect(res.status).toBe(409);
});
it('keeps event recording and admin diagnostics available while compatible pricing is unconfigured',async()=>{
 const c={...config,AI_INPUT_USD_PER_MILLION:undefined,AI_OUTPUT_USD_PER_MILLION:undefined,AI_MAX_OUTPUT_TOKENS:'15000'};
 const status=await worker.fetch(new Request('https://test/admin/ai/status',{headers:{Authorization:'Bearer test-admin-secret'}}),c);
 expect(status.status).toBe(200);expect(await status.json()).toMatchObject({automatic_replies:false,configuration_valid:false,provider_key_configured:true,configuration_error:{code:'missing_ai_price_ceiling'}});
});
it('supports the selected bounded 15000-token output cap and enforces its reservation cost',async()=>{
 const c={...config,AI_MAX_OUTPUT_TOKENS:'15000',AI_CALL_USD_LIMIT:'0.03'};expect(aiConfig(c).maxOutputTokens).toBe(15000);
 const r=await seed();await expect(reserve(c,r.event_id,24000)).rejects.toMatchObject({code:'input_budget_exceeded'});
});
it('enforces the daily call allowance even when a subscription gateway has no per-token fees',async()=>{
 const c={...config,AI_BILLING_MODE:'subscription',AI_INPUT_USD_PER_MILLION:undefined,AI_OUTPUT_USD_PER_MILLION:undefined,AI_MAX_OUTPUT_TOKENS:'15000',AI_DAILY_CALL_LIMIT:'1'};
 expect(aiConfig(c).inputMicrosPerToken).toBe(0);expect(aiConfig(c).maxOutputTokens).toBe(15000);
 const r=await seed(),id=await reserve(c,r.event_id,24000);await settle(c,id,3000,12000);
 expect(await base.DB.prepare("SELECT spent_micros FROM ai_budget WHERE bucket='total'").first('spent_micros')).toBe(0);
 await expect(reserve(c,r.event_id,24000)).rejects.toMatchObject({code:'budget_exhausted'});
});
it('freezes a subscription gateway that reports tokens above the requested limits',async()=>{
 const c={...config,AI_BILLING_MODE:'subscription'};const r=await seed(),id=await reserve(c,r.event_id,24000);await settle(c,id,2000,9999);
 expect(await base.DB.prepare("SELECT value FROM ai_settings WHERE key='budget_frozen'").first('value')).toBe('true');
});
it('never sends a compatible gateway key to the official DeepSeek endpoint',async()=>{
 const fn=vi.fn();vi.stubGlobal('fetch',fn);
 await expect(provider({...config,AI_PROVIDER:'deepseek',DEEPSEEK_API_KEY:undefined}).start('local','question','event')).rejects.toMatchObject({code:'missing_deepseek_key'});
 expect(fn).not.toHaveBeenCalled();
});
it('verifies the persisted reply against the actual source discussion and bot author',async()=>{
 const r=await seed(),replyId=crypto.randomUUID();await enqueueEvent(config,r,true,false);
 await base.DB.prepare("UPDATE ai_jobs SET status='done',discussion_id=?,reply_comment_id=? WHERE event_id=?").bind(DISC,replyId,r.event_id).run();
 vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
  const u=new URL(String(url));if(u.pathname==='/v1/users/me')return Response.json({id:BOT});
  return Response.json({id:u.pathname.split('/').at(-1),discussion_id:DISC,created_by:{id:BOT},rich_text:[{plain_text:u.pathname.endsWith(replyId)?'已回答':'测试问题'}]});
 }));
 const res=await worker.fetch(new Request(`https://test/admin/ai/replies/${r.event_id}`,{headers:{Authorization:'Bearer test-admin-secret'}}),config);
 expect(await res.json()).toMatchObject({verified_original_discussion:true,verified_bot_author:true,question:'测试问题',reply:'已回答'});
 expect(res.headers.get('Cache-Control')).toBe('no-store');
});
it('passes a strict JSON schema through a compatible Responses endpoint',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(_url:RequestInfo|URL,init?:RequestInit)=>{
  const b=JSON.parse(String(init?.body));expect(b.text.format).toMatchObject({type:'json_schema',strict:true,schema:{required:['answer','summary']}});
  return Response.json({id:'resp_strict',status:'completed',output:[{type:'message',content:[{type:'output_text',text:answer}]}],usage:{input_tokens:1000,output_tokens:200}});
 }));expect((await provider({...config,AI_API_PROTOCOL:'responses',AI_JSON_MODE:'json_schema'}).start('local','question','event')).status).toBe('completed');
});
it('encrypts malformed generation diagnostics and only regenerates a confirmed failed pilot',async()=>{
 let starts=0;const row=await seed();
 const mock=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(String(url));
  if(u.hostname==='gateway.example'){starts++;return Response.json({...payload('generation_'+starts),choices:[{finish_reason:'stop',message:{content:starts===1?'unstructured model answer':answer}}]})}
  if(u.pathname==='/v1/users/me')return Response.json({id:BOT});
  if(u.pathname.startsWith('/v1/comments/'))return Response.json({id:row.comment_id,discussion_id:DISC,parent:{type:'page_id',page_id:PAGE},rich_text:[{plain_text:'解释定义'}],created_by:{id:W},created_time:new Date().toISOString()});
  if(u.pathname==='/v1/comments'&&init?.method==='POST')return Response.json({id:crypto.randomUUID(),discussion_id:DISC});
  if(u.pathname==='/v1/comments')return Response.json({results:[],has_more:false});
  if(u.pathname===`/v1/blocks/${PAGE}/children`)return Response.json({results:[],has_more:false});
  throw new Error('unexpected');
 });vi.stubGlobal('fetch',mock);
 await enqueueEvent(config,row,true,false);await processPageOnce(config,pageKey(row));
 expect(await base.DB.prepare('SELECT status FROM ai_jobs').first('status')).toBe('failed');
 const stored=await base.DB.prepare('SELECT output_cipher FROM ai_generation_results').first<string>('output_cipher');expect(stored).toBeTruthy();expect(stored).not.toContain('unstructured');
 const diagnostic=await worker.fetch(new Request(`https://test/admin/ai/diagnostics/${row.event_id}`,{headers:{Authorization:'Bearer test-admin-secret'}}),config);
 expect(await diagnostic.json()).toMatchObject({results:[{diagnostic_code:'json_parse:chars=25',output_preview:'unstructured model answer'}]});
 const next={...config,PAGE_JOBS:{idFromName:()=>({}),get:()=>({fetch:async()=>new Response('',{status:202})})} as unknown as DurableObjectNamespace};
 const regenerate=await worker.fetch(new Request(`https://test/admin/ai/jobs/${row.event_id}/regenerate`,{method:'POST',headers:{Authorization:'Bearer test-admin-secret'},body:JSON.stringify({allow_regeneration:true})}),next);
 expect(regenerate.status).toBe(202);await processPageOnce(next,pageKey(row));await processPageOnce(next,pageKey(row));
 expect(await base.DB.prepare('SELECT status FROM ai_jobs').first('status')).toBe('done');expect(starts).toBe(2);
 expect(await base.DB.prepare('SELECT COUNT(*) n FROM ai_generation_results').first('n')).toBe(2);
 expect(await base.DB.prepare('SELECT COUNT(*) n FROM ai_generation_results WHERE output_cipher IS NOT NULL').first('n')).toBe(0);
});
