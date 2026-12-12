import {Env,ServiceError} from '../types';
import {encryptToken,decryptToken,digest,hex} from '../security';
import {aiConfig,dayBucket,setting} from '../ai/config';
import {renderDiagram} from './render';
import {searchImage} from './search';
import {generateImage,imageConfig} from './generate';
import {MediaError,MediaPlan,parsePlan,MAX_IMAGE_BYTES} from './types';
import {imageMime,jsonResponse} from './network';
export interface MediaAsset {id:string;event_id:string;kind:string;plan_cipher:string|null;plan_hash:string;status:string;mime:string|null;byte_length:number|null;sha256:string|null;credit:string;upload_id:string|null;upload_expires_at:number|null;reply_comment_id:string|null;error_code:string|null;reservation_id:string|null;failures:number;available_at:number;created_at:number;updated_at:number}
export const assetId=(eventId:string)=>'reply:'+eventId;
export const mediaOn=(env:Env)=>env.AI_MEDIA_ENABLED==='true';
export async function asset(env:Env,id:string){return env.DB.prepare('SELECT * FROM ai_media_assets WHERE id=?').bind(id).first<MediaAsset>()}
async function patch(env:Env,id:string,values:Record<string,string|number|null>) {
 const entries=Object.entries({...values,updated_at:Date.now()});
 await env.DB.prepare(`UPDATE ai_media_assets SET ${entries.map(([k])=>k+'=?').join(',')} WHERE id=?`).bind(...entries.map(([,v])=>v),id).run();
}
export async function createAsset(env:Env,id:string,eventId:string,plan:MediaPlan) {
 const body=JSON.stringify(parsePlan(plan)),hash=await digest(body),now=Date.now();
 if(!env.CONTENT_ENCRYPTION_KEY)throw new MediaError('missing_content_key','Content encryption is required for media');
 // Remove expired intermediate content on use; retain only status/IDs for audit.
 const stale=await env.DB.prepare("SELECT * FROM ai_media_assets WHERE updated_at<? AND (plan_cipher IS NOT NULL OR status NOT IN ('done','failed','needs_review')) LIMIT 20").bind(now-7*86400000).all<MediaAsset>();
 for(const old of stale.results){
  if(old.reservation_id)await settleImage(env,old.reservation_id);
  await env.DB.batch([env.DB.prepare('DELETE FROM ai_media_chunks WHERE asset_id=?').bind(old.id),env.DB.prepare("UPDATE ai_media_assets SET plan_cipher=NULL,status=CASE WHEN status IN ('done','failed','needs_review') THEN status ELSE 'failed' END,error_code=COALESCE(error_code,'media_expired'),updated_at=? WHERE id=?").bind(now,old.id)]);
 }
 await env.DB.prepare('INSERT OR IGNORE INTO ai_media_assets(id,event_id,kind,plan_cipher,plan_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').bind(id,eventId,plan.kind,await encryptToken(body,env.CONTENT_ENCRYPTION_KEY),hash,now,now).run();
 const row=(await asset(env,id))!;
 if(row.plan_hash!==hash)throw new MediaError('media_plan_conflict','This idempotency key already has a different media plan');
 return row;
}
async function reserveImage(env:Env,row:MediaAsset) {
 const c=aiConfig(env),price=imageConfig(env).micros,day=dayBucket(),id=crypto.randomUUID();
 const max=Number(env.AI_IMAGE_DAILY_LIMIT??'3');
 if(!Number.isInteger(max)||max<1||max>10)throw new MediaError('media_image_limit','Image daily limit must be 1 to 10');
 if(await setting(env,'budget_frozen')==='true')throw new MediaError('budget_frozen','AI budget is frozen');
 const results=await env.DB.batch([
  env.DB.prepare('INSERT OR IGNORE INTO ai_budget(bucket) VALUES(?)').bind(day),
  env.DB.prepare("INSERT OR IGNORE INTO ai_budget(bucket) VALUES('total')"),
  env.DB.prepare(`INSERT INTO ai_media_reservations(id,asset_id,day_bucket,reserved_micros,created_at)
   SELECT ?,?,?,?,? WHERE (SELECT calls FROM ai_budget WHERE bucket=?)<?
   AND (SELECT COUNT(*) FROM ai_media_reservations WHERE day_bucket=?)<?
   AND (SELECT spent_micros+reserved_micros FROM ai_budget WHERE bucket=?)+?<=?
   AND (SELECT spent_micros+reserved_micros FROM ai_budget WHERE bucket='total')+?<=?`)
   .bind(id,row.id,day,price,Date.now(),day,c.dailyCalls,day,max,day,price,c.dailyMicros,price,c.totalMicros),
  env.DB.prepare("UPDATE ai_budget SET calls=calls+1,reserved_micros=reserved_micros+? WHERE bucket IN (?,'total') AND EXISTS(SELECT 1 FROM ai_media_reservations WHERE id=?)").bind(price,day,id),
  env.DB.prepare("UPDATE ai_media_assets SET status='creating',reservation_id=?,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM ai_media_reservations WHERE id=?)").bind(id,Date.now(),row.id,id),
 ]);
 if(!results[2].meta.changes)throw new MediaError('media_budget_exhausted','Image daily limit or shared AI budget exhausted');
 return id;
}
async function settleImage(env:Env,id:string,rejected=false) {
 const r=await env.DB.prepare('SELECT * FROM ai_media_reservations WHERE id=?').bind(id).first<{state:string;day_bucket:string;reserved_micros:number}>();
 if(!r||r.state!=='reserved')return;
 await env.DB.batch([
  env.DB.prepare("UPDATE ai_budget SET reserved_micros=reserved_micros-?,spent_micros=spent_micros+? WHERE bucket IN (?,'total') AND EXISTS(SELECT 1 FROM ai_media_reservations WHERE id=? AND state='reserved')").bind(r.reserved_micros,rejected?0:r.reserved_micros,r.day_bucket,id),
  env.DB.prepare("UPDATE ai_media_reservations SET state=? WHERE id=? AND state='reserved'").bind(rejected?'rejected':'charged',id),
 ]);
}
async function saveImage(env:Env,id:string,data:Uint8Array,mime:string,credit:string) {
 if(data.byteLength>MAX_IMAGE_BYTES||imageMime(data)!==mime)throw new MediaError('media_image_type','Invalid bounded image data');
 const statements:D1PreparedStatement[]=[env.DB.prepare('DELETE FROM ai_media_chunks WHERE asset_id=?').bind(id)];
 for(let offset=0,index=0;offset<data.length;offset+=131072,index++){
  const part=data.subarray(offset,offset+131072);let raw='';for(const b of part)raw+=String.fromCharCode(b);
  statements.push(env.DB.prepare('INSERT INTO ai_media_chunks(asset_id,chunk_index,cipher) VALUES(?,?,?)').bind(id,index,await encryptToken(btoa(raw),env.CONTENT_ENCRYPTION_KEY!)));
 }
 const hash=hex(new Uint8Array(await crypto.subtle.digest('SHA-256',data)));
 statements.push(env.DB.prepare("UPDATE ai_media_assets SET status='ready',mime=?,byte_length=?,sha256=?,credit=?,updated_at=? WHERE id=?").bind(mime,data.length,hash,credit,Date.now(),id));
 await env.DB.batch(statements);
}
async function loadImage(env:Env,row:MediaAsset) {
 const chunks=await env.DB.prepare('SELECT cipher FROM ai_media_chunks WHERE asset_id=? ORDER BY chunk_index').bind(row.id).all<{cipher:string}>();
 const data=new Uint8Array(row.byte_length??0);let offset=0;
 for(const {cipher} of chunks.results){const part=atob(await decryptToken(cipher,env.CONTENT_ENCRYPTION_KEY!));for(const c of part)data[offset++]=c.charCodeAt(0)}
 if(offset!==data.length||hex(new Uint8Array(await crypto.subtle.digest('SHA-256',data)))!==row.sha256)throw new MediaError('media_blob_corrupt','Encrypted media checksum mismatch');
 return data;
}
async function notion(env:Env,path:string,body?:BodyInit,json=false) {
 if(!env.NOTION_TOKEN)throw new MediaError('missing_notion_token','Notion token is required');
 const headers:Record<string,string>={Authorization:`Bearer ${env.NOTION_TOKEN}`,'Notion-Version':env.NOTION_API_VERSION};if(json)headers['Content-Type']='application/json';
 return jsonResponse(await fetch('https://api.notion.com/v1/'+path,{method:body?'POST':'GET',headers,body,redirect:'manual',signal:AbortSignal.timeout(20000)}));
}
/** One bounded step per call. Generation is checkpointed before its first network write. */
export async function stepAsset(env:Env,id:string) {
 let row=await asset(env,id);if(!row)return null;
 if(row.status==='uploaded'&&(row.upload_expires_at??Infinity)<Date.now()){
  await patch(env,id,{status:'ready',upload_id:null});row=(await asset(env,id))!;
 }
 if(['uploaded','failed','needs_review','done'].includes(row.status)||row.available_at>Date.now())return row;
 const lock=await env.DB.prepare('UPDATE ai_media_assets SET lease_until=? WHERE id=? AND lease_until<?').bind(Date.now()+125000,id,Date.now()).run();
 if(!lock.meta.changes)return row;
 try{
  row=(await asset(env,id))!;
  if(row.status==='creating'){
   if(row.reservation_id)await settleImage(env,row.reservation_id);
   throw new MediaError('media_generation_unknown','Interrupted image creation requires review; no repeat generation');
  }
  if(row.status==='planned'){
   const plan=parsePlan(JSON.parse(await decryptToken(row.plan_cipher!,env.CONTENT_ENCRYPTION_KEY!)))!;
   let image:{data:Uint8Array;mime:string;credit:string};
   if(plan.kind==='diagram')image={data:await renderDiagram(plan.diagram!),mime:'image/png',credit:'技术示意图（程序绘制；结构与参数仍须结合题目核对）。'};
   else if(plan.kind==='search')image=await searchImage(plan);
   else {
    row.reservation_id=await reserveImage(env,row);row.status='creating';
    image=await generateImage(env,plan);
   }
   await saveImage(env,id,image.data,image.mime,image.credit);
   if(row.reservation_id)await settleImage(env,row.reservation_id);
  }else if(row.status==='ready'){
   const ext=row.mime==='image/jpeg'?'jpg':row.mime==='image/webp'?'webp':'png';
   const upload=await notion(env,'file_uploads',JSON.stringify({mode:'single_part',filename:`study-${row.event_id.slice(0,8)}.${ext}`,content_type:row.mime}),true);
   if(typeof upload.id!=='string'||!['pending','uploaded'].includes(upload.status))throw new MediaError('media_notion_upload','Notion did not return a valid upload');
   await patch(env,id,{status:upload.status==='uploaded'?'uploaded':'upload_created',upload_id:upload.id,upload_expires_at:upload.expiry_time?Date.parse(upload.expiry_time):Date.now()+3500000});
  }else if(row.status==='upload_created'){
   const upload=await notion(env,'file_uploads/'+encodeURIComponent(row.upload_id!));
   if(upload.status==='uploaded')await patch(env,id,{status:'uploaded'});
   else if(upload.status==='expired'||(row.upload_expires_at??Infinity)<Date.now())await patch(env,id,{status:'ready',upload_id:null});
   else if(upload.status==='pending'){
    const data=await loadImage(env,row),form=new FormData();form.set('file',new Blob([data],{type:row.mime!}),'study.'+(row.mime==='image/jpeg'?'jpg':row.mime==='image/webp'?'webp':'png'));
    const sent=await notion(env,'file_uploads/'+encodeURIComponent(row.upload_id!)+'/send',form);
    if(sent.status!=='uploaded')throw new MediaError('media_notion_pending','Notion has not completed the upload',true,10);
    await patch(env,id,{status:'uploaded'});
   }else throw new MediaError('media_notion_upload','Notion upload failed');
  }
 }catch(error){
  const e=error instanceof ServiceError?error:new MediaError('media_network','Media operation failed or timed out',true,15);
  const explicitReject=/^media_http_4\d\d$/.test(e.code);
  if(row.reservation_id)await settleImage(env,row.reservation_id,explicitReject);
  const unknown=e.code==='media_generation_unknown'||(row.status==='creating'&&!explicitReject);
  const retry=!unknown&&e.retryable&&row.failures<2;
  await patch(env,id,{status:unknown?'needs_review':retry?(row.status==='creating'?'planned':row.status):'failed',failures:row.failures+1,error_code:e.code,available_at:Date.now()+Math.max(10000,e.retryAfter*1000)});
  console.warn(JSON.stringify({event:'media_step_error',asset_id:id,code:e.code}));
 }finally{await env.DB.prepare('UPDATE ai_media_assets SET lease_until=0 WHERE id=?').bind(id).run()}
 return asset(env,id);
}
export async function completedMedia(env:Env,id:string) {
 const row=await asset(env,id);if(!row)return {attachments:[] as string[],suffix:''};
 if(row.status==='uploaded')return {attachments:[row.upload_id!],suffix:'\n\n'+row.credit};
 const reason=row.status==='needs_review'?'配图生成结果暂未确认，已停止自动重试':row.error_code==='media_budget_exhausted'?'今日生图额度或费用限额已用完':row.error_code==='media_search_empty'?'未找到合适且可获取的资料图片':'配图暂时未能完成';
 return {attachments:[] as string[],suffix:`\n\n${reason}，本次保留文字解答。`};
}
export async function clearMedia(env:Env,id:string,replyId:string) {
 await env.DB.batch([env.DB.prepare('DELETE FROM ai_media_chunks WHERE asset_id=?').bind(id),env.DB.prepare("UPDATE ai_media_assets SET plan_cipher=NULL,status=CASE WHEN status IN ('uploaded','reply_sending') THEN 'done' ELSE status END,reply_comment_id=?,updated_at=? WHERE id=?").bind(replyId,Date.now(),id)]);
}
