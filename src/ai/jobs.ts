import {Env,EventRow,ServiceError,idKey} from '../types';
import {buildContext,NotionClient,plain} from '../notion';
import {encryptToken,decryptToken,digest} from '../security';
import {aiConfig,productionEnabled,profileKey,assertProviderReady,setting} from './config';
import {reserve,settle} from './budget';
import {modelInput} from './context';
import {provider,AIResult,ProviderError} from './provider';
import {postReply,ReplyError,visibleReply} from './reply';
import {assetId,asset,createAsset,stepAsset,completedMedia,clearMedia,mediaOn} from '../media/store';
export interface Job {
 event_id:string;page_key:string;page_id:string;workspace_id:string;comment_id:string;
 discussion_id:string|null;reply_parent_id:string|null;mode:string;status:string;phase:string;
 attempts:number;failures:number;available_at:number;created_at:number;updated_at:number;response_id:string|null;
 conversation_id:string|null;reservation_id:string|null;reply_cipher:string|null;reply_hash:string|null;
 reply_comment_id:string|null;error_code:string|null;error_message:string|null;poll_count:number;
 generation:number;lease_token:string|null;lease_until:number;profile_key:string;continuity_used:number;
}
interface Discussion {conversation_id:string|null;generation:number;turns:number;history_tokens:number;summary_cipher:string|null;last_event_id:string|null;last_event_ms:number;state:string;provider:string;model:string;profile_key:string}
export const ACTIVE="('queued','running','retry','waiting_ai','reply_unknown')";
async function patch(env:Env,id:string,values:Record<string,string|number|null>) {
 const entries=Object.entries({...values,updated_at:Date.now()});
 await env.DB.prepare(`UPDATE ai_jobs SET ${entries.map(([key])=>key+'=?').join(',')} WHERE event_id=?`).bind(...entries.map(([,v])=>v),id).run();
}
async function eventStatus(env:Env,id:string,status:string,error?:ServiceError) {
 await env.DB.prepare('UPDATE events SET status=?,error_code=?,error_message=?,completed_at=? WHERE event_id=?').bind(status,error?.code??null,error?.message??null,status==='processed'?new Date().toISOString():null,id).run();
}
export const pageKey=(row:EventRow)=>`${idKey(row.workspace_id)}:${idKey(row.page_id!)}`;
export async function wakePage(env:Env,key:string) {
 if(!env.PAGE_JOBS)throw new ServiceError('missing_page_queue','PAGE_JOBS Durable Object binding is required',true);
 const stub=env.PAGE_JOBS.get(env.PAGE_JOBS.idFromName(key));
 const response=await stub.fetch('https://page-queue.internal/wake',{method:'POST',body:JSON.stringify({page_key:key})});
 if(!response.ok)throw new ServiceError('queue_unavailable','Could not schedule durable page processing',true);
}
export async function enqueueEvent(env:Env,row:EventRow,manualTest=false,wake=true) {
 if(row.event_type!=='comment.created'||!row.page_id||!row.comment_id){
  if(row.status==='received')await eventStatus(env,row.event_id,'record_only');
  console.log(JSON.stringify({event:'notion_record_only',event_id:row.event_id,event_type:row.event_type,page_id:row.page_id}));
  return {status:'record_only'};
 }
 const authors=JSON.parse(row.authors_json) as Array<{id:string;type:string}>;
 if(authors.length&&authors.every(a=>a.type!=='person')){await eventStatus(env,row.event_id,'ignored_bot');return {status:'ignored_bot'}}
 const own=await env.DB.prepare('SELECT 1 FROM ai_replies WHERE comment_id=?').bind(row.comment_id).first();
 if(own){await eventStatus(env,row.event_id,'ignored_bot');return {status:'ignored_bot'}}
 const old=await env.DB.prepare('SELECT * FROM ai_jobs WHERE event_id=?').bind(row.event_id).first<Job>();
 if(old){
  if(manualTest){
   if(!['record_only','paused','failed','waiting_configuration','budget_blocked'].includes(old.status)||old.response_id||old.reply_comment_id)throw new ServiceError('test_not_replayable','This job cannot be regenerated or replied to again');
   await patch(env,row.event_id,{status:'queued',phase:'queued',mode:'test',profile_key:await profileKey(env),available_at:Date.now(),error_code:null,error_message:null});
  }else if(!['queued','running','retry','waiting_ai','reply_unknown'].includes(old.status))return {status:old.status};
 }else{
  const active=manualTest||await productionEnabled(env);
  await env.DB.prepare(`INSERT OR IGNORE INTO ai_jobs(event_id,page_key,page_id,workspace_id,comment_id,mode,status,available_at,created_at,updated_at,profile_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
   .bind(row.event_id,pageKey(row),row.page_id,row.workspace_id,row.comment_id,manualTest?'test':'automatic',active?'queued':'record_only',Date.now(),Date.now(),Date.now(),active?await profileKey(env):'').run();
  if(!active){await eventStatus(env,row.event_id,'record_only');console.log(JSON.stringify({event:'notion_record_only',event_id:row.event_id,page_id:row.page_id,comment_id:row.comment_id}));return {status:'record_only'}}
 }
 await eventStatus(env,row.event_id,'queued');
 if(wake)await wakePage(env,pageKey(row));
 return {status:'queued'};
}
async function getDiscussion(env:Env,job:Job):Promise<Discussion> {
 const c=aiConfig(env);
 await env.DB.prepare(`INSERT OR IGNORE INTO ai_discussions(workspace_id,page_id,discussion_id,provider,model,updated_at) VALUES(?,?,?,?,?,?)`).bind(job.workspace_id,job.page_id,job.discussion_id,c.provider,c.model,Date.now()).run();
 return (await env.DB.prepare('SELECT * FROM ai_discussions WHERE workspace_id=? AND page_id=? AND discussion_id=?').bind(job.workspace_id,job.page_id,job.discussion_id).first<Discussion>())!;
}
async function newConversation(env:Env,job:Job,discussion:Discussion) {
 const c=aiConfig(env);const id=await provider(env).createConversation({pageId:job.page_id,discussionId:job.discussion_id!});
 const generation=discussion.generation+1;
 await env.DB.prepare('UPDATE ai_discussions SET conversation_id=?,generation=?,turns=0,history_tokens=0,provider=?,model=?,profile_key=?,updated_at=? WHERE workspace_id=? AND page_id=? AND discussion_id=?').bind(id,generation,c.provider,c.model,job.profile_key,Date.now(),job.workspace_id,job.page_id,job.discussion_id).run();
 discussion.conversation_id=id;discussion.generation=generation;discussion.turns=0;discussion.history_tokens=0;
 await patch(env,job.event_id,{conversation_id:id,generation});job.conversation_id=id;job.generation=generation;
}
async function acceptResult(env:Env,job:Job,result:AIResult) {
 if(!['queued','in_progress'].includes(result.status))await env.DB.batch([
  env.DB.prepare('UPDATE ai_generation_results SET output_cipher=NULL WHERE created_at<?').bind(Date.now()-7*86400000),
  env.DB.prepare('INSERT OR IGNORE INTO ai_generation_results(event_id,response_id,status,diagnostic_code,output_cipher,input_tokens,output_tokens,created_at,profile_key) VALUES(?,?,?,?,?,?,?,?,?)').bind(job.event_id,result.id,result.status,result.invalidReason??null,result.outputPreview?await encryptToken(result.outputPreview,env.CONTENT_ENCRYPTION_KEY!):null,result.inputTokens??null,result.outputTokens??null,Date.now(),job.profile_key),
 ]);
 if(result.status!=='completed'){
  if(['queued','in_progress'].includes(result.status)){
   if(job.poll_count>=24)throw new ServiceError('ai_poll_limit','AI task exceeded its bounded polling window; response ID retained for manual inspection');
   await patch(env,job.event_id,{status:'waiting_ai',phase:'ai_pending',response_id:result.id,available_at:Date.now()+5000,poll_count:job.poll_count+1});return;
  }
  if(job.reservation_id)await settle(env,job.reservation_id,result.inputTokens,result.outputTokens);
  throw new ServiceError('ai_'+result.status,'AI response did not complete; response ID retained');
 }
 if(job.reservation_id)await settle(env,job.reservation_id,result.inputTokens,result.outputTokens);
 if(await setting(env,'budget_frozen')==='true')throw new ServiceError('budget_frozen','Provider usage exceeded its reservation or configured token allowance; generation is frozen');
 if(!result.answer||!result.summary)throw new ServiceError('ai_empty_output','AI response did not include an answer and summary');
 if(mediaOn(env)&&result.media)await createAsset(env,assetId(job.event_id),job.event_id,result.media);
 const key=env.CONTENT_ENCRYPTION_KEY!;
 const answer=await encryptToken(result.answer+(mediaOn(env)&&result.mediaWarning?'\n\n配图规格未通过校验，本次保留文字解答。':''),key);const summary=await encryptToken(result.summary,key);
 const consumed=(result.inputTokens??aiConfig(env).maxInputTokens)+(result.outputTokens??aiConfig(env).maxOutputTokens);
 await env.DB.batch([
  env.DB.prepare('UPDATE ai_jobs SET status=\'queued\',phase=?,response_id=?,reply_cipher=?,reply_hash=?,available_at=?,updated_at=? WHERE event_id=?').bind(mediaOn(env)&&result.media?'media_ready':'reply_ready',result.id,answer,await digest(visibleReply(result.answer)),Date.now(),Date.now(),job.event_id),
  env.DB.prepare(`UPDATE ai_discussions SET summary_cipher=?,turns=turns+1,history_tokens=?,last_event_id=?,last_event_ms=MAX(last_event_ms,?),updated_at=? WHERE workspace_id=? AND page_id=? AND discussion_id=? AND (last_event_id IS NULL OR last_event_id!=?)`)
   .bind(summary,consumed,job.event_id,Date.parse((await env.DB.prepare('SELECT timestamp FROM events WHERE event_id=?').bind(job.event_id).first<string>('timestamp'))!),Date.now(),job.workspace_id,job.page_id,job.discussion_id,job.event_id),
 ]);
}
async function finishReply(env:Env,job:Job,commentId:string) {
 await env.DB.batch([
  env.DB.prepare('INSERT OR IGNORE INTO ai_replies(comment_id,event_id,discussion_id,created_at) VALUES(?,?,?,?)').bind(commentId,job.event_id,job.discussion_id,Date.now()),
  env.DB.prepare("UPDATE ai_jobs SET status='done',phase='done',reply_comment_id=?,reply_cipher=NULL,lease_token=NULL,lease_until=0,error_code=NULL,error_message=NULL,updated_at=? WHERE event_id=?").bind(commentId,Date.now(),job.event_id),
  env.DB.prepare('UPDATE ai_generation_results SET output_cipher=NULL WHERE event_id=?').bind(job.event_id),
  env.DB.prepare("UPDATE events SET status='processed',error_code=NULL,error_message=NULL,completed_at=? WHERE event_id=?").bind(new Date().toISOString(),job.event_id),
  ...(job.mode==='test'?[env.DB.prepare(`INSERT OR IGNORE INTO ai_test_evidence(event_id,page_id,discussion_id,conversation_id,generation,continuity_used,reply_comment_id,provider,model,created_at,profile_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
   .bind(job.event_id,job.page_id,job.discussion_id,job.conversation_id,job.generation,job.continuity_used,commentId,aiConfig(env).provider,aiConfig(env).model,Date.now(),job.profile_key)]:[]),
 ]);
 if(mediaOn(env))try{await clearMedia(env,assetId(job.event_id),commentId)}catch{console.warn(JSON.stringify({event:'media_cleanup_deferred',event_id:job.event_id}))}
 console.log(JSON.stringify({event:'ai_reply_complete',event_id:job.event_id,page_id:job.page_id,discussion_id:job.discussion_id,reply_comment_id:commentId}));
}
async function reconcile(env:Env,job:Job,answer:string) {
 const known=await env.DB.prepare('SELECT comment_id FROM ai_replies WHERE event_id=?').bind(job.event_id).first<string>('comment_id');
 if(known){await finishReply(env,job,known);return}
 if(mediaOn(env)&&(await asset(env,assetId(job.event_id)))?.upload_id)throw new ServiceError('reply_needs_review','Attachment reply outcome is ambiguous; inspect the original discussion before any resend');
 const client=new NotionClient(env);const self=await client.me();const expected=visibleReply(answer);
 const assigned=await env.DB.prepare('SELECT comment_id FROM ai_replies WHERE event_id!=?').bind(job.event_id).all<{comment_id:string}>();
 const used=new Set(assigned.results.map(r=>r.comment_id));
 const matches=(await client.comments(job.reply_parent_id!)).filter(c=>c.discussion_id===job.discussion_id&&c.created_by.id===self.id&&!used.has(c.id)&&Date.parse(c.created_time)>=job.created_at&&plain(c.rich_text)===expected);
 if(matches.length===1){await finishReply(env,job,matches[0].id);return}
 if(job.poll_count>=3||matches.length>1)throw new ServiceError('reply_needs_review','Ambiguous Notion write could not be safely reconciled; automatic resend is prohibited');
 await patch(env,job.event_id,{status:'reply_unknown',phase:'reply_unknown',poll_count:job.poll_count+1,available_at:Date.now()+20000});
}
async function advance(env:Env,job:Job) {
 if(job.profile_key!==await profileKey(env))throw new ServiceError('provider_config_changed','Backend/model/protocol changed; restore the original profile before resuming this job');
 if(!env.CONTENT_ENCRYPTION_KEY)throw new ServiceError('missing_content_key','CONTENT_ENCRYPTION_KEY Secret is required');
 const source=(await env.DB.prepare('SELECT * FROM events WHERE event_id=?').bind(job.event_id).first<EventRow>())!;
 if(job.phase==='queued'){
  if(job.mode!=='test'&&!await productionEnabled(env)){await patch(env,job.event_id,{status:'record_only'});await eventStatus(env,job.event_id,'record_only');return}
  assertProviderReady(env);
  const context=await buildContext(source,env);
  if(typeof context==='string'){await patch(env,job.event_id,{status:context==='bot'?'ignored_bot':'ignored_scope'});await eventStatus(env,job.event_id,context==='bot'?'ignored_bot':'ignored_scope');return}
  if(!context.discussionId||!context.commentParentId)throw new ServiceError('missing_discussion','Original discussion and parent IDs are required');
  job.discussion_id=context.discussionId;job.reply_parent_id=context.commentParentId;
  await env.DB.batch([
   env.DB.prepare('UPDATE ai_jobs SET discussion_id=?,reply_parent_id=? WHERE event_id=?').bind(job.discussion_id,job.reply_parent_id,job.event_id),
   env.DB.prepare('UPDATE events SET discussion_id=? WHERE event_id=?').bind(job.discussion_id,job.event_id),
   env.DB.prepare('INSERT INTO ai_chapters(workspace_id,page_id,notes_hash,updated_at) VALUES(?,?,?,?) ON CONFLICT(workspace_id,page_id) DO UPDATE SET notes_hash=excluded.notes_hash,updated_at=excluded.updated_at').bind(job.workspace_id,job.page_id,await digest(context.pageText),Date.now()),
  ]);
  const discussion=await getDiscussion(env,job);
  if(discussion.state!=='active')throw new ServiceError('discussion_needs_review','This discussion is quarantined after an ambiguous AI request');
  const summary=discussion.summary_cipher?await decryptToken(discussion.summary_cipher,env.CONTENT_ENCRYPTION_KEY):'';
  job.continuity_used=summary.trim()?1:0;
  await patch(env,job.event_id,{continuity_used:job.continuity_used});
  const input=modelInput(context,summary,env);const c=aiConfig(env);
  if((job.attempts>0&&!job.conversation_id)||!discussion.conversation_id||discussion.turns>=c.turns||discussion.history_tokens>c.maxInputTokens/2||discussion.provider!==c.provider||discussion.model!==c.model||discussion.profile_key!==job.profile_key)await newConversation(env,job,discussion);
  else {job.conversation_id=discussion.conversation_id;job.generation=discussion.generation;await patch(env,job.event_id,{conversation_id:job.conversation_id,generation:job.generation})}
  let count=await provider(env).countInput(job.conversation_id!,input);
  if(count>c.maxInputTokens&&discussion.turns>0){await newConversation(env,job,discussion);count=await provider(env).countInput(job.conversation_id!,input)}
  job.reservation_id=await reserve(env,job.event_id,count);
  job.phase='response_creating';
  await patch(env,job.event_id,{phase:'response_creating',reservation_id:job.reservation_id});
  const result=await provider(env).start(job.conversation_id!,input,job.event_id);
  job.response_id=result.id;
  job.phase='ai_pending';
  await patch(env,job.event_id,{response_id:result.id,phase:'ai_pending'});
  await acceptResult(env,job,result);return;
 }
 if(job.phase==='response_creating'){
  if(job.reservation_id)await settle(env,job.reservation_id);
  if(job.discussion_id)await env.DB.prepare("UPDATE ai_discussions SET state='needs_review' WHERE workspace_id=? AND page_id=? AND discussion_id=?").bind(job.workspace_id,job.page_id,job.discussion_id).run();
  throw new ServiceError('ai_create_needs_review','Response creation may have succeeded before interruption; no automatic duplicate generation');
 }
 if(job.phase==='ai_pending') {await acceptResult(env,job,await provider(env).retrieve(job.response_id!));return}
 if(job.phase==='media_ready'){
  if(!mediaOn(env)){await patch(env,job.event_id,{status:'queued',phase:'reply_ready',available_at:Date.now()});return}
  const row=await stepAsset(env,assetId(job.event_id));
  if(row&&!['uploaded','failed','needs_review','done'].includes(row.status)){await patch(env,job.event_id,{status:'queued',available_at:Math.max(Date.now()+100,row.available_at)});return}
  const media=await completedMedia(env,assetId(job.event_id));
  const previous=await decryptToken(job.reply_cipher!,env.CONTENT_ENCRYPTION_KEY);
  const answer=previous.endsWith(media.suffix)?previous:previous+media.suffix;
  await patch(env,job.event_id,{status:'queued',phase:'reply_ready',reply_cipher:await encryptToken(answer,env.CONTENT_ENCRYPTION_KEY),reply_hash:await digest(visibleReply(answer)),available_at:Date.now()});return;
 }
 if(['reply_ready','reply_sending','reply_unknown'].includes(job.phase)){
  if(job.mode!=='test'&&!await productionEnabled(env)){await patch(env,job.event_id,{status:'paused'});return}
  const answer=await decryptToken(job.reply_cipher!,env.CONTENT_ENCRYPTION_KEY);
  if(job.phase!=='reply_ready'){await reconcile(env,job,answer);return}
  await patch(env,job.event_id,{phase:'reply_sending'});
  const row=mediaOn(env)?await asset(env,assetId(job.event_id)):null;
  if(row?.status==='uploaded'&&(row.upload_expires_at??Infinity)<Date.now()){await patch(env,job.event_id,{status:'queued',phase:'media_ready',available_at:Date.now()});return}
  const comment=await postReply(env,job.discussion_id!,answer,row?.status==='uploaded'&&row.upload_id?[row.upload_id]:[]);
  await finishReply(env,job,comment.id);
 }
}
/** One bounded state transition per alarm; no model generation in the webhook request. */
export async function processPageOnce(env:Env,key:string) {
 const now=Date.now();const token=crypto.randomUUID();
 const lock=await env.DB.prepare(`INSERT INTO ai_page_locks(page_key,lease_token,lease_until) VALUES(?,?,?)
   ON CONFLICT(page_key) DO UPDATE SET
     lease_token = excluded.lease_token,
     lease_until = excluded.lease_until
   WHERE ai_page_locks.lease_until < ?`).bind(key,token,now+180000,now).run();
 if(!lock.meta.changes)return;
 let job:Job|null=null;
 try {
  // The oldest active job blocks later jobs on this page, including between AI polls.
  job=await env.DB.prepare(`SELECT * FROM ai_jobs WHERE page_key=? AND status IN ${ACTIVE} ORDER BY created_at,event_id LIMIT 1`).bind(key).first<Job>();
  if(!job||job.available_at>now)return;
  await patch(env,job.event_id,{status:'running',attempts:job.attempts+1,lease_token:token,lease_until:now+180000});
  await advance(env,job);
 } catch(error) {
  if(!job)throw error;
  const e=error instanceof ServiceError?error:new ServiceError('ai_internal','Internal AI processing error; persisted stage retained',true,10);
  const knownRejected=error instanceof ProviderError&&!error.ambiguous&&job.phase==='response_creating'&&!job.response_id;
  if(job.reservation_id&&knownRejected)await settle(env,job.reservation_id,0,0);
  if(error instanceof ReplyError&&error.ambiguous){await patch(env,job.event_id,{status:'reply_unknown',phase:'reply_unknown',poll_count:0,available_at:Date.now()+10000,error_code:e.code,error_message:e.message})}
  else if(error instanceof ProviderError&&error.ambiguous){
   if(job.reservation_id)await settle(env,job.reservation_id);
   if(job.discussion_id)await env.DB.prepare("UPDATE ai_discussions SET state='needs_review' WHERE workspace_id=? AND page_id=? AND discussion_id=?").bind(job.workspace_id,job.page_id,job.discussion_id).run();
   await patch(env,job.event_id,{status:'needs_review',error_code:e.code,error_message:e.message});
  }else{
   const config=e.code.startsWith('missing_')||e.code==='provider_config_changed'||/^(openai|ai)_(401|403)$/.test(e.code)||e.code==='notion_reply_403';
   const status=config?'waiting_configuration':e.code.includes('budget')?'budget_blocked':e.code.includes('needs_review')?'needs_review':e.retryable&&job.failures<7?'retry':'failed';
   // An explicit 429/4xx response did not create a model response; reset only that known-safe stage.
   await patch(env,job.event_id,{status,failures:job.failures+1,...(knownRejected?{phase:'queued',reservation_id:null}:{}),...(error instanceof ReplyError&&!error.ambiguous?{phase:'reply_ready'}:{}),available_at:Date.now()+Math.min(300000,Math.max(e.retryAfter*1000,2000*2**Math.min(job.failures,7))),error_code:e.code,error_message:e.message});
  }
  await eventStatus(env,job.event_id,'ai_'+e.code,e);
  console.warn(JSON.stringify({event:'ai_job_error',event_id:job.event_id,code:e.code}));
 } finally {
  if(job)await env.DB.prepare('UPDATE ai_jobs SET lease_token=NULL,lease_until=0 WHERE event_id=? AND lease_token=?').bind(job.event_id,token).run();
  await env.DB.prepare('UPDATE ai_page_locks SET lease_token=NULL,lease_until=0 WHERE page_key=? AND lease_token=?').bind(key,token).run();
 }
}
