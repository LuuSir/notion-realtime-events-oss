import {env} from 'cloudflare:workers';
import {applyD1Migrations} from 'cloudflare:test';
import {beforeAll,beforeEach,afterEach,it,expect,vi} from 'vitest';
import worker from '../src/index';
import {Env,NotionEvent} from '../src/types';
import {runtimeEnv,saveConfig,configView} from '../src/ai/runtime';
import {profileKey,productionEnabled} from '../src/ai/config';
import {imageConfig} from '../src/media/generate';
import {recordEvent} from '../src/store';
const base=env as unknown as Env & {TEST_MIGRATIONS:Parameters<typeof applyD1Migrations>[1]};
const config:Env={...base,AI_ASYNC_ENABLED:'true',AUTO_REPLY_ENABLED:'true',AI_PROVIDER:'compatible',AI_MODEL:'gateway-model',AI_API_PROTOCOL:'responses',AI_JSON_MODE:'json_schema',AI_BILLING_MODE:'subscription',AI_BASE_URL:'https://gateway.example/v1',AI_API_KEY:'test-gateway-secret',DEEPSEEK_API_KEY:'test-deepseek-secret',AI_IMAGE_SUBSCRIPTION_BASE_URL:'https://gateway.example/v1',AI_IMAGE_BILLING_MODE:'subscription',AI_MEDIA_ENABLED:'true',AI_CALL_USD_LIMIT:'0.10'};
const deep={AI_PROVIDER:'deepseek',AI_MODEL:'deepseek-flash',AI_BILLING_MODE:'metered',AI_API_PROTOCOL:'chat_completions',AI_JSON_MODE:'json_object',AI_INPUT_USD_PER_MILLION:'0.3',AI_OUTPUT_USD_PER_MILLION:'1.2',DEEPSEEK_THINKING:'enabled',DEEPSEEK_REASONING_EFFORT:'high'};
async function admin(path:string,body?:unknown,options:RequestInit={}){
 return worker.fetch(new Request('https://worker.example'+path,{method:body?'POST':'GET',...options,headers:{Authorization:'Bearer test-admin-secret',...options.headers},body:body?JSON.stringify(body):undefined}),config);
}
beforeAll(async()=>applyD1Migrations(base.DB,base.TEST_MIGRATIONS));
beforeEach(async()=>{
 await base.DB.batch(['DELETE FROM ai_test_evidence','DELETE FROM ai_replies','DELETE FROM ai_reservations','DELETE FROM ai_jobs','DELETE FROM deliveries','DELETE FROM events','DELETE FROM ai_discussions','DELETE FROM ai_budget','DELETE FROM ai_page_locks',"DELETE FROM ai_settings WHERE key='runtime_config_v1'","UPDATE ai_settings SET value='false'"].map(q=>base.DB.prepare(q)));
});
afterEach(()=>vi.unstubAllGlobals());
it('serves a non-sensitive login shell with strict CSP while every dashboard data API requires authentication',async()=>{
 for(const path of ['/admin','/admin/','/admin/ui/app.js','/admin/ui/style.css']){
  const response=await worker.fetch(new Request('https://worker.example'+path),config);
  expect(response.status).toBe(200);expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  const body=await response.text();expect(body).not.toContain('test-admin-secret');expect(body).not.toContain('test-deepseek-secret');expect(body).not.toContain('gateway-model');
  if(path.endsWith('.css'))expect(body).toContain(':root{color-scheme:light');
 }
 for(const path of ['/admin/ai/config','/admin/ai/status','/admin/ai/jobs','/admin/ai/media','/admin/events'])expect((await worker.fetch(new Request('https://worker.example'+path),config)).status).toBe(401);
 expect((await worker.fetch(new Request('https://worker.example/admin',{method:'POST'}),config)).status).toBe(405);
 expect((await worker.fetch(new Request('https://worker.example/admin',{method:'HEAD'}),config)).status).toBe(200);
});
it('shows provider readiness and exports only allowlisted non-secret configuration',async()=>{
 const response=await admin('/admin/ai/config'),body=await response.json<any>();
 expect(body).toMatchObject({revision:0,source:'deployment',effective:{AI_PROVIDER:'compatible'},providers:expect.arrayContaining([{id:'deepseek',label:'DeepSeek 官方',key_configured:true}])});
 expect(JSON.stringify(body)).not.toContain('test-deepseek-secret');expect(JSON.stringify(body)).not.toContain('test-gateway-secret');expect(body.effective.ADMIN_TOKEN).toBeUndefined();
});
it('switches the persistent profile to official DeepSeek, pauses approval, and keeps image keys on their pinned gateway',async()=>{
 await config.DB.prepare("UPDATE ai_settings SET value='true' WHERE key IN ('auto_reply_enabled','production_approved')").run();
 const response=await admin('/admin/ai/config',{revision:0,overrides:deep,confirm_profile_change:true});
 expect(response.status).toBe(200);expect(await response.json()).toMatchObject({revision:1,profile_changed:true,requires_acceptance:true});
 const effective=await runtimeEnv(config);expect(effective).toMatchObject(deep);
 const status=await admin('/admin/ai/status');expect(await status.json()).toMatchObject({provider:'deepseek',base_url:'https://api.deepseek.com/v1',automatic_replies:false,production_approved:false,configuration_valid:true});
 const image=imageConfig(effective);expect(image).toMatchObject({base:'https://gateway.example/v1',key:'test-gateway-secret',micros:0});expect(image.key).not.toBe(effective.DEEPSEEK_API_KEY);
 expect(await productionEnabled(effective)).toBe(false);
 const approval=await admin('/admin/ai/approve',{confirmed:true});expect(approval.status).toBe(409);
});
it('requires explicit profile confirmation, real prices and an existing target secret before saving',async()=>{
 expect((await admin('/admin/ai/config',{revision:0,overrides:deep})).status).toBe(409);
 await expect(saveConfig({...config,DEEPSEEK_API_KEY:undefined},{revision:0,overrides:deep,confirm_profile_change:true})).rejects.toMatchObject({code:'provider_secret_missing'});
 const unpriced={...deep};delete (unpriced as any).AI_INPUT_USD_PER_MILLION;
 expect((await admin('/admin/ai/config',{revision:0,overrides:unpriced,confirm_profile_change:true})).status).toBe(409);
 expect((await admin('/admin/ai/config',{revision:0,overrides:{...deep,AI_BILLING_MODE:'subscription'},confirm_profile_change:true})).status).toBe(409);
 expect((await configView(config)).revision).toBe(0);
});
it('rejects credential/destination/scope edits, oversized budgets and cross-origin writes without changing configuration',async()=>{
 for(const extra of [{AI_API_KEY:'new-secret'},{AI_BASE_URL:'https://evil.example/v1'},{ALLOWED_PAGE_IDS:'*'},{AUTO_REPLY_ENABLED:'true'},{AI_MODEL:'x\nprivate'},{AI_DAILY_CALL_LIMIT:'100000'}]){
  expect((await admin('/admin/ai/config',{revision:0,overrides:{...deep,...extra},confirm_profile_change:true})).status).toBe(409);
 }
 const excessive=await admin('/admin/ai/config',{revision:0,overrides:{...deep,AI_MAX_OUTPUT_TOKENS:'16000',AI_CALL_USD_LIMIT:'0.001'},confirm_profile_change:true});
 expect(await excessive.json()).toMatchObject({error:'reservation_exceeds_limit'});
 expect((await admin('/admin/ai/config',{revision:0,overrides:deep,confirm_profile_change:true},{headers:{Origin:'https://evil.example'}})).status).toBe(403);
 expect((await configView(config)).revision).toBe(0);
});
it('retains approval for an unchanged backend and detects stale or concurrent edits atomically',async()=>{
 await config.DB.prepare("UPDATE ai_settings SET value='true' WHERE key IN ('auto_reply_enabled','production_approved')").run();
 const saved=await admin('/admin/ai/config',{revision:0,overrides:{AI_DAILY_CALL_LIMIT:'18'}});expect(saved.status).toBe(200);expect(await saved.json()).toMatchObject({profile_changed:false});
 expect(await config.DB.prepare("SELECT value FROM ai_settings WHERE key='production_approved'").first('value')).toBe('true');
 expect((await admin('/admin/ai/config',{revision:0,overrides:{}})).status).toBe(409);
 const responses=await Promise.all([admin('/admin/ai/config',{revision:1,overrides:{AI_DAILY_CALL_LIMIT:'15'}}),admin('/admin/ai/config',{revision:1,overrides:{AI_DAILY_CALL_LIMIT:'16'}})]);
 expect(responses.map(r=>r.status).sort()).toEqual([200,409]);expect((await configView(config)).revision).toBe(2);
});
it('does not change configuration while a page task is in flight',async()=>{
 const id=crypto.randomUUID(),page=crypto.randomUUID(),event:NotionEvent={id,type:'comment.created',timestamp:new Date().toISOString(),workspace_id:page,subscription_id:page,integration_id:page,authors:[{id:page,type:'person'}],entity:{id:crypto.randomUUID(),type:'comment'},data:{page_id:page}};
 await recordEvent(config.DB,event);
 await config.DB.prepare("INSERT INTO ai_jobs(event_id,page_key,page_id,workspace_id,comment_id,mode,status,available_at,created_at,updated_at) VALUES(?,?,?,?,?,'test','running',0,0,0)").bind(id,'page',page,page,event.entity.id).run();
 const response=await admin('/admin/ai/config',{revision:0,overrides:deep,confirm_profile_change:true});expect(await response.json()).toMatchObject({error:'jobs_in_progress'});expect((await configView(config)).revision).toBe(0);
});
it('restores deployment defaults and never changes old token charges on a profile switch',async()=>{
 const original=await profileKey(config);
 await config.DB.prepare("INSERT INTO ai_budget(bucket,calls,spent_micros) VALUES('total',7,1234)").run();
 await saveConfig(config,{revision:0,overrides:deep,confirm_profile_change:true});
 await saveConfig(config,{revision:1,overrides:{},confirm_profile_change:true});
 expect(await profileKey(await runtimeEnv(config))).toBe(original);
 expect((await configView(config)).source).toBe('deployment');
 expect(await config.DB.prepare("SELECT calls,spent_micros FROM ai_budget WHERE bucket='total'").first()).toEqual({calls:7,spent_micros:1234});
});
it('discovers DeepSeek models with its official endpoint and key without switching the current provider',async()=>{
 const fn=vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  expect(String(url)).toBe('https://api.deepseek.com/v1/models');expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-deepseek-secret');
  return Response.json({data:[{id:'deepseek-flash'}]});
 });vi.stubGlobal('fetch',fn);
 const response=await admin('/admin/ai/models?provider=deepseek');expect(response.status).toBe(200);expect(await response.json()).toMatchObject({models:['deepseek-flash']});
 expect((await runtimeEnv(config)).AI_PROVIDER).toBe('compatible');expect(await config.DB.prepare('SELECT COUNT(*) n FROM ai_budget').first('n')).toBe(0);
});
