import {Env,EventRow,ServiceError,idKey} from '../types';
import {NotionClient,plain} from '../notion';
import {readBody} from '../security';
import {Job,enqueueEvent,wakePage} from './jobs';
import {aiConfig,productionEnabled,setting,profileKey,providerKey} from './config';
import {CompatibleProvider} from './compatible';
import {decryptToken} from '../security';
import {mediaAdmin} from '../media/admin';
import {configView,saveConfig} from './runtime';
import {readAnchor} from '../selection/read';
import {selectionAdmin} from '../selection/admin';
const json=(value:unknown,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
export async function aiAdmin(request:Request,env:Env,deployed:Env=env):Promise<Response> {
 const url=new URL(request.url);
 if(request.method==='GET'&&url.pathname==='/admin/ai/notion')return selectionAdmin(request,env);
 const selection=url.pathname.match(/^\/admin\/ai\/selection\/([a-f0-9-]{36})$/i);
 if(request.method==='GET'&&selection){
  const event=await env.DB.prepare('SELECT * FROM events WHERE event_id=?').bind(selection[1]).first<EventRow>();
  if(!event?.comment_id||!event.page_id)return json({error:'existing_comment_event_required'},409);
  const client=new NotionClient(env);
  if(!await client.inScope(event.page_id))return json({error:'outside_allowed_notes'},403);
  const comment=await client.comment(event.comment_id);
  if(idKey(await client.resolvePage(comment.parent))!==idKey(event.page_id))return json({error:'page_id_mismatch'},409);
  const anchor=await readAnchor(env,client,event.page_id,comment.discussion_id,comment.parent.block_id);
  return json({event_id:event.event_id,page_id:event.page_id,comment_id:comment.id,discussion_id:comment.discussion_id,anchor});
 }
 if(request.method==='GET'&&url.pathname==='/admin/ai/config')return json(await configView(deployed));
 if(request.method==='GET'&&url.pathname==='/admin/ai/media')return mediaAdmin(request,env);
 if(request.method==='GET'&&url.pathname==='/admin/ai/status'){
  const usage=await env.DB.prepare('SELECT * FROM ai_budget ORDER BY bucket DESC LIMIT 35').all();
  const counts=await env.DB.prepare('SELECT status,COUNT(*) count FROM ai_jobs GROUP BY status').all();
  let c:ReturnType<typeof aiConfig>;
  try{c=aiConfig(env)}catch(error){
   if(!(error instanceof ServiceError))throw error;
   return json({automatic_replies:false,production_approved:await setting(env,'production_approved')==='true',configuration_valid:false,configuration_error:{code:error.code,message:error.message},provider:env.AI_PROVIDER??'openai',model:env.AI_MODEL,provider_key_configured:!!providerKey(env),openai_key_configured:!!env.OPENAI_API_KEY,content_encryption_configured:!!env.CONTENT_ENCRYPTION_KEY,jobs:counts.results,budgets:usage.results});
  }
  return json({automatic_replies:await productionEnabled(env),configuration_valid:true,production_approved:await setting(env,'production_approved')==='true',budget_frozen:await setting(env,'budget_frozen')==='true',provider:c.provider,model:c.model,protocol:c.protocol,base_url:c.baseUrl,transport_encrypted:c.baseUrl.startsWith('https:'),provider_key_configured:!!providerKey(env),openai_key_configured:!!env.OPENAI_API_KEY,content_encryption_configured:!!env.CONTENT_ENCRYPTION_KEY,profile_key:await profileKey(env),limits:c,jobs:counts.results,budgets:usage.results});
 }
 if(request.method==='GET'&&url.pathname==='/admin/ai/models'){
  const target=url.searchParams.get('provider')??env.AI_PROVIDER;
  if(!['compatible','deepseek'].includes(target??''))return json({error:'compatible_or_deepseek_provider_required'},400);
  // Read-only model discovery never takes a destination URL from a request.
  const config={...env,AI_PROVIDER:target,AI_BILLING_MODE:target==='deepseek'?'metered':env.AI_BILLING_MODE,AI_INPUT_USD_PER_MILLION:env.AI_INPUT_USD_PER_MILLION??'1',AI_OUTPUT_USD_PER_MILLION:env.AI_OUTPUT_USD_PER_MILLION??'4'};
  try{return json({provider:target,base_url:aiConfig(config).baseUrl,models:await new CompatibleProvider(config).models()})}
  catch(error){if(error instanceof ServiceError)return json({error:error.code,message:error.message},409);throw error}
 }
 if(request.method==='GET'&&url.pathname==='/admin/ai/jobs'){
  const limit=Math.min(100,Math.max(1,Math.floor(Number(url.searchParams.get('limit')))||25));
  const rows=await env.DB.prepare('SELECT event_id,page_id,discussion_id,mode,status,phase,attempts,failures,response_id,conversation_id,generation,reply_comment_id,error_code,error_message,created_at,updated_at FROM ai_jobs ORDER BY created_at DESC LIMIT ?').bind(limit).all();
  return json({jobs:rows.results});
 }
 const replyMatch=url.pathname.match(/^\/admin\/ai\/replies\/([a-f0-9-]{36})$/i);
 if(request.method==='GET'&&replyMatch){
  const job=await env.DB.prepare('SELECT * FROM ai_jobs WHERE event_id=?').bind(replyMatch[1]).first<Job>();
  if(!job?.reply_comment_id)return json({error:'confirmed_reply_required'},409);
  const client=new NotionClient(env);
  const source=await client.comment(job.comment_id),reply=await client.comment(job.reply_comment_id),self=await client.me();
  return json({event_id:job.event_id,page_id:job.page_id,discussion_id:job.discussion_id,question:plain(source.rich_text),reply:plain(reply.rich_text),reply_comment_id:reply.id,attachment_count:reply.attachments?.length??0,attachment_categories:reply.attachments?.map(a=>a.category)??[],verified_original_discussion:reply.discussion_id===job.discussion_id&&source.discussion_id===job.discussion_id,verified_bot_author:idKey(reply.created_by.id)===idKey(self.id)});
 }
 const diagnosticMatch=url.pathname.match(/^\/admin\/ai\/diagnostics\/([a-f0-9-]{36})$/i);
 if(request.method==='GET'&&diagnosticMatch){
  const rows=await env.DB.prepare('SELECT * FROM ai_generation_results WHERE event_id=? ORDER BY created_at DESC LIMIT 5').bind(diagnosticMatch[1]).all<{response_id:string;status:string;diagnostic_code:string|null;output_cipher:string|null;input_tokens:number|null;output_tokens:number|null}>();
  return json({results:await Promise.all(rows.results.map(async({output_cipher,...row})=>({...row,output_preview:output_cipher&&env.CONTENT_ENCRYPTION_KEY?await decryptToken(output_cipher,env.CONTENT_ENCRYPTION_KEY):null})))});
 }
 if(request.method!=='POST')return json({error:'not_found'},404);
 let body:Record<string,unknown>;
 try {body=JSON.parse(new TextDecoder().decode(await readBody(request,url.pathname==='/admin/ai/media/test'?32768:8192)));if(!body||Array.isArray(body))throw new Error()}
 catch{return json({error:'invalid_json'},400)}
 try{
  if(url.pathname.startsWith('/admin/ai/notion/'))return selectionAdmin(request,env,body);
  if(url.pathname==='/admin/ai/config')return json(await saveConfig(deployed,body));
  if(url.pathname==='/admin/ai/media/test'||url.pathname==='/admin/ai/media/initialize')return mediaAdmin(request,env,body);
  if(url.pathname==='/admin/ai/test'){
   if(body.allow_reply!==true||typeof body.event_id!=='string')return json({error:'event_id_and_explicit_allow_reply_required'},400);
   const row=await env.DB.prepare('SELECT * FROM events WHERE event_id=?').bind(body.event_id).first<EventRow>();
   if(!row||row.event_type!=='comment.created'||!row.comment_id)return json({error:'existing_comment_event_required'},400);
   return json(await enqueueEvent(env,row,true),202);
  }
  if(url.pathname==='/admin/ai/approve'){
   if(body.confirmed!==true)return json({error:'explicit_confirmation_required'},400);
   const c=aiConfig(env);
   const profile=await profileKey(env);
   const evidence=await env.DB.prepare(`SELECT page_id,discussion_id,COUNT(DISTINCT event_id) count,MAX(continuity_used) continuity FROM ai_test_evidence WHERE provider=? AND model=? AND profile_key=? GROUP BY page_id,discussion_id HAVING count>=2 AND continuity=1 LIMIT 1`).bind(c.provider,c.model,profile).first();
   if(!evidence)return json({error:'real_two_turn_same_discussion_test_required'},409);
   if(!providerKey(env)||!env.CONTENT_ENCRYPTION_KEY)return json({error:'ai_secrets_missing'},409);
   if(await setting(env,'budget_frozen')==='true')return json({error:'budget_frozen'},409);
   await env.DB.batch([
    env.DB.prepare("UPDATE ai_settings SET value='true' WHERE key='production_approved'"),
    env.DB.prepare("UPDATE ai_settings SET value=? WHERE key='approved_provider'").bind(c.provider),
    env.DB.prepare("UPDATE ai_settings SET value=? WHERE key='approved_model'").bind(c.model),
    env.DB.prepare("UPDATE ai_settings SET value=? WHERE key='approved_profile'").bind(profile),
   ]);
   return json({approved:true,automatic_replies:await productionEnabled(env)});
  }
  if(url.pathname==='/admin/ai/mode'){
   if(typeof body.enabled!=='boolean')return json({error:'enabled_boolean_required'},400);
   if(body.enabled&&(env.AUTO_REPLY_ENABLED!=='true'||await setting(env,'production_approved')!=='true'))return json({error:'production_gate_or_deployment_switch_closed'},409);
   if(body.enabled&&await setting(env,'approved_profile')!==await profileKey(env))return json({error:'provider_profile_not_approved'},409);
   if(body.enabled&&await setting(env,'budget_frozen')==='true')return json({error:'budget_frozen'},409);
   await env.DB.prepare("UPDATE ai_settings SET value=? WHERE key='auto_reply_enabled'").bind(String(body.enabled)).run();
   return json({automatic_replies:await productionEnabled(env)});
  }
  const regenerate=url.pathname.match(/^\/admin\/ai\/jobs\/([a-f0-9-]{36})\/regenerate$/i);
  if(regenerate){
   if(body.allow_regeneration!==true)return json({error:'explicit_regeneration_required'},400);
   const job=await env.DB.prepare('SELECT * FROM ai_jobs WHERE event_id=?').bind(regenerate[1]).first<Job>();
   if(!job||job.mode!=='test'||job.status!=='failed'||!['ai_invalid_output','ai_empty_output','ai_incomplete'].includes(job.error_code??'')||!job.response_id||job.reply_comment_id||job.reply_cipher)return json({error:'confirmed_failed_test_output_required'},409);
   if(await setting(env,'budget_frozen')==='true')return json({error:'budget_frozen'},409);
   await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO ai_generation_results(event_id,response_id,status,diagnostic_code,created_at,profile_key) VALUES(?,?,?,?,?,?)').bind(job.event_id,job.response_id,'failed',job.error_code,job.updated_at,job.profile_key),
    env.DB.prepare("UPDATE ai_jobs SET status='queued',phase='queued',failures=0,error_code=NULL,error_message=NULL,response_id=NULL,reservation_id=NULL,conversation_id=NULL,generation=0,poll_count=0,profile_key=?,available_at=?,updated_at=? WHERE event_id=? AND status='failed'").bind(await profileKey(env),Date.now(),Date.now(),job.event_id),
   ]);
   await wakePage(env,job.page_key);return json({queued:true,previous_response_id:job.response_id},202);
  }
  const match=url.pathname.match(/^\/admin\/ai\/jobs\/([a-f0-9-]{36})\/retry$/i);
  if(match){
   const job=await env.DB.prepare('SELECT * FROM ai_jobs WHERE event_id=?').bind(match[1]).first<Job>();
   if(!job)return json({error:'not_found'},404);
   if(!['failed','waiting_configuration','budget_blocked','paused','needs_review'].includes(job.status))return json({error:'job_not_retryable'},409);
   if(job.phase==='response_creating')return json({error:'ambiguous_ai_creation_requires_provider_reconciliation'},409);
   if(job.mode!=='test'&&!await productionEnabled(env))return json({error:'automatic_replies_disabled'},409);
   await env.DB.prepare("UPDATE ai_jobs SET status='queued',failures=0,available_at=?,updated_at=? WHERE event_id=?").bind(Date.now(),Date.now(),job.event_id).run();
   await wakePage(env,job.page_key);return json({queued:true},202);
  }
  return json({error:'not_found'},404);
 }catch(error){
  if(error instanceof ServiceError)return json({error:error.code,message:error.message},409);
  throw error;
 }
}
