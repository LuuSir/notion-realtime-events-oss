import {Env,EventRow,ServiceError,idKey} from '../types';
import {NotionClient} from '../notion';
import {postReply,ReplyError} from '../ai/reply';
import {asset,createAsset,stepAsset,clearMedia} from './store';
import {parsePlan,MediaError} from './types';
import {initializeMedia} from './migrate';
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
export async function mediaAdmin(request:Request,env:Env,body?:Record<string,unknown>) {
 const url=new URL(request.url);
 if(request.method==='POST'&&url.pathname==='/admin/ai/media/initialize'){
  if(body?.confirm_schema!==true)return json({error:'confirm_schema_required'},400);
  return json(await initializeMedia(env));
 }
 if(request.method==='GET'&&url.pathname==='/admin/ai/media'){
  const rows=await env.DB.prepare('SELECT id,event_id,kind,status,mime,byte_length,upload_id,reply_comment_id,error_code,created_at,updated_at FROM ai_media_assets ORDER BY created_at DESC LIMIT 30').all();
  return json({enabled:env.AI_MEDIA_ENABLED==='true',image_model:env.AI_IMAGE_MODEL??'gpt-image-2',image_daily_limit:Number(env.AI_IMAGE_DAILY_LIMIT??'3'),search_provider:'wikimedia_commons',assets:rows.results});
 }
 if(request.method!=='POST'||url.pathname!=='/admin/ai/media/test')return json({error:'not_found'},404);
 try{
  if(typeof body?.event_id!=='string'||typeof body.post_reply!=='boolean'||(body.post_reply&&body.allow_reply!==true))return json({error:'event_id_post_reply_and_explicit_allow_reply_required'},400);
  const plan=parsePlan(body.media);if(!plan)return json({error:'media_plan_required'},400);
  const event=await env.DB.prepare('SELECT * FROM events WHERE event_id=?').bind(body.event_id).first<EventRow>();
  if(!event||event.event_type!=='comment.created'||!event.comment_id||!event.page_id)return json({error:'existing_comment_event_required'},409);
  const client=new NotionClient(env);
  if(!await client.inScope(event.page_id))return json({error:'outside_allowed_notes'},403);
  const comment=await client.comment(event.comment_id),self=await client.me();
  if(idKey(comment.created_by.id)===idKey(self.id)||idKey(await client.resolvePage(comment.parent))!==idKey(event.page_id))return json({error:'human_comment_in_allowed_page_required'},403);
  const id=`pilot:${plan.kind}:${event.event_id}`;
  const existing=await createAsset(env,id,event.event_id,plan);
  if(existing.reply_comment_id&&existing.status==='reply_sending')await clearMedia(env,id,existing.reply_comment_id);
  const row=(await stepAsset(env,id))!;
  if(row.status==='uploaded'&&body.post_reply){
   const claimed=await env.DB.prepare("UPDATE ai_media_assets SET status='reply_sending',updated_at=? WHERE id=? AND status='uploaded'").bind(Date.now(),id).run();
   if(claimed.meta.changes){
    try{
     const reply=await postReply(env,comment.discussion_id,`补充配图：${plan.title}\n${row.credit}`,[row.upload_id!]);
     await clearMedia(env,id,reply.id);
    }catch(error){
     const ambiguous=!(error instanceof ReplyError)||error.ambiguous;
     await env.DB.prepare('UPDATE ai_media_assets SET status=?,error_code=?,updated_at=? WHERE id=?').bind(ambiguous?'needs_review':'uploaded',error instanceof ServiceError?error.code:'media_reply_unknown',Date.now(),id).run();
    }
   }
  }
  const current=(await asset(env,id))!;
  let verified:unknown;
  if(current.reply_comment_id){
   const reply=await client.comment(current.reply_comment_id);
   verified={original_discussion:reply.discussion_id===comment.discussion_id,bot_author:idKey(reply.created_by.id)===idKey(self.id),attachment_count:reply.attachments?.length??0,categories:reply.attachments?.map(a=>a.category)??[]};
  }
  return json({id,status:current.status,kind:current.kind,byte_length:current.byte_length,error_code:current.error_code,reply_comment_id:current.reply_comment_id,verified},['planned','ready','creating','upload_created'].includes(current.status)?202:200);
 }catch(error){if(error instanceof ServiceError)return json({error:error.code,message:error.message},409);throw new MediaError('media_test_failed','Media test failed')}
}
