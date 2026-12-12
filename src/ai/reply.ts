import {Comment,Env,ServiceError} from '../types';
export class ReplyError extends ServiceError {
  constructor(code:string,message:string,retryable=false,public ambiguous=false,retryAfter=10){super(code,message,retryable,retryAfter)}
}
type InputText={type:'text';text:{content:string}}|{type:'equation';equation:{expression:string}};
export function replyParts(answer:string):InputText[] {
  const parts:InputText[]=[];
  const addText=(text:string)=>{let chunk='';for(const ch of text){if(chunk.length+ch.length>1800){parts.push({type:'text',text:{content:chunk}});chunk=''}chunk+=ch}if(chunk)parts.push({type:'text',text:{content:chunk}})};
  let offset=0;
  for(const match of answer.matchAll(/\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]/g)) {
    addText(answer.slice(offset,match.index));const expression=(match[1]??match[2]).trim();
    if(expression&&expression.length<=1000)parts.push({type:'equation',equation:{expression}});else addText(match[0]);
    offset=match.index!+match[0].length;
  }
  addText(answer.slice(offset));
  if(!parts.length||parts.length>90)throw new ReplyError('reply_too_large','Reply cannot be represented within Notion rich-text limits');
  return parts;
}
export const visibleReply=(answer:string)=>replyParts(answer).map(p=>p.type==='text'?p.text.content:p.equation.expression).join('');
export async function postReply(env:Env,discussionId:string,answer:string,uploadIds:string[]=[]):Promise<Comment> {
  if(uploadIds.length>3||uploadIds.some(id=>!/^[a-f0-9-]{36}$/i.test(id)))throw new ReplyError('invalid_reply_attachments','Invalid Notion upload IDs');
  const body=JSON.stringify({discussion_id:discussionId,rich_text:replyParts(answer),...(uploadIds.length?{attachments:uploadIds.map(file_upload_id=>({type:'file_upload',file_upload_id}))}:{})});
  let response:Response;
  try {response=await fetch('https://api.notion.com/v1/comments',{method:'POST',headers:{Authorization:`Bearer ${env.NOTION_TOKEN}`,'Notion-Version':env.NOTION_API_VERSION,'Content-Type':'application/json'},body,redirect:'manual',signal:AbortSignal.timeout(10000)})}
  catch {throw new ReplyError('notion_reply_unknown','Notion reply outcome is unknown; reconcile before any resend',true,true)}
  if(!response.ok){
    await response.body?.cancel();
    if(response.status===429)throw new ReplyError('notion_reply_rate_limit','Notion reply rate limited',true,false,Math.min(300,Number(response.headers.get('Retry-After'))||10));
    if(response.status>=500||response.status===408)throw new ReplyError('notion_reply_unknown','Notion reply outcome is ambiguous',true,true);
    throw new ReplyError(`notion_reply_${response.status}`,response.status===403?'Enable Insert comments capability for this integration':`Notion reply returned HTTP ${response.status}`);
  }
  let comment:Comment;try{comment=await response.json<Comment>()}catch{throw new ReplyError('notion_reply_unknown','Notion accepted the reply but returned unreadable data',true,true)}
  if(!comment.id||comment.discussion_id!==discussionId)throw new ReplyError('notion_reply_unknown','Returned reply did not confirm the original discussion ID',true,true);
  if(uploadIds.length&&(comment.attachments?.length??0)!==uploadIds.length)throw new ReplyError('notion_reply_unknown','Notion did not confirm all reply attachments',true,true);
  return comment;
}
