import {Env,ServiceError,RichText} from '../types';
import {NotionClient,plain} from '../notion';
import {fetchDiscussionPage} from './mcp';
import {CommentAnchor,parseAnchor,boundedText} from './parse';
import {selectionAccessToken} from './auth';
/** Caller must first verify the page's allowlist and the comment's parent page. */
export async function readAnchor(env:Env,client:NotionClient,pageId:string,discussionId:string,restBlockId?:string):Promise<CommentAnchor> {
 if(env.NOTION_SELECTION_ENABLED!=='true')return {status:'disabled',source:'none'};
 let result:CommentAnchor;
 try{
  const token=await selectionAccessToken(env);
  result=token?parseAnchor(await fetchDiscussionPage(pageId,token),pageId,discussionId,restBlockId):{status:'not_configured',source:'none',errorCode:'mcp_authorization_required'};
 }catch(error){result={status:'unavailable',source:'none',errorCode:error instanceof ServiceError?error.code:'mcp_read_failed'}}
 if(result.status==='exact')return result;
 if(restBlockId)try{
  const block=await client.block(restBlockId),data=block[block.type] as {rich_text?:RichText[];caption?:RichText[];expression?:string}|undefined;
  const text=data?.expression??plain(data?.rich_text??data?.caption??[]);
  if(text.trim())return {status:'block_only',source:'notion_rest',blockId:restBlockId,blockText:boundedText(text,1500),errorCode:result.errorCode??result.status};
 }catch{/* A missing fallback must not discard a valid comment question. */}
 return result;
}
