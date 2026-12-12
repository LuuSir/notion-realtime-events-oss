import {Parser} from 'htmlparser2';
import {idKey} from '../types';
export interface CommentAnchor {
 status:'exact'|'not_configured'|'not_found'|'unavailable'|'ambiguous'|'block_only'|'disabled';
 source:'notion_mcp'|'notion_rest'|'none';
 blockId?:string;
 selectedText?:string;
 selectedTextTruncated?:boolean;
 blockText?:string;
 errorCode?:string;
}
const UUID=/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
export function boundedText(value:string,maxBytes:number) {
 let result='',size=0;
 for(const char of value){const n=new TextEncoder().encode(char).length;if(size+n>maxBytes)break;result+=char;size+=n;}
 return result;
}
function discussion(value:string,pageId:string,discussionId:string):string|null {
 const m=/^discussion:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(value);
 if(!m||!m.slice(1).every(v=>UUID.test(v))||idKey(m[1])!==idKey(pageId)||idKey(m[3])!==idKey(discussionId))return null;
 return m[2];
}
function withoutCode(input:string) {
 let fence='',length=0;const lines:string[]=[];
 for(const line of input.split('\n')){
  const match=/^\s{0,3}(`{3,}|~{3,})/.exec(line);
  if(match){if(!fence){fence=match[1][0];length=match[1].length;}else if(match[1][0]===fence&&match[1].length>=length){fence='';}continue;}
  if(!fence)lines.push(line.replace(/(`+)([^`\n]*)\1/g,(_all,ticks,body)=>ticks+body.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')+ticks));
 }
 return lines.join('\n');
}
/** Native spans only; abbreviated text-context previews are never used as quotes. */
export function parseAnchor(markdown:string,pageId:string,discussionId:string,restBlockId?:string):CommentAnchor {
 if(new TextEncoder().encode(markdown).length>1024*1024)return {status:'unavailable',source:'none',errorCode:'mcp_page_too_large'};
 const matches:Array<{block:string;text:string}>=[];
 let inContent=0,depth=0,ignored=0,dangerous=0;
 const captures:Array<{depth:number;block:string;text:string}>=[];
 const parser=new Parser({
  onopentag(name,attributes){
   depth++;
   if(name==='content')inContent++;
   if(['code','pre','script','style'].includes(name))ignored++;
   if(['script','style'].includes(name))dangerous++;
   if(inContent&&!ignored&&name==='span'&&attributes['discussion-urls']){
    const blocks=[...new Set(attributes['discussion-urls'].split(/\s+/).map(u=>discussion(u,pageId,discussionId)).filter((b):b is string=>!!b))];
    if(blocks.length===1&&!captures.length)captures.push({depth,block:blocks[0],text:''});
   }
   if(inContent&&!ignored&&name==='br')for(const c of captures)c.text+='\n';
  },
  ontext(text){if(inContent&&!dangerous)for(const capture of captures)capture.text+=text;},
  onclosetag(name){
   for(let i=captures.length-1;i>=0;i--)if(captures[i].depth===depth){matches.push({block:captures[i].block,text:captures[i].text});captures.splice(i,1);}
   if(name==='content')inContent--;
   if(['code','pre','script','style'].includes(name))ignored--;
   if(['script','style'].includes(name))dangerous--;
   depth--;
  },
 },{decodeEntities:true,recognizeSelfClosing:true});
 parser.end(withoutCode(markdown));
 const found=matches.filter(m=>m.text.trim());
 if(!found.length)return {status:'not_found',source:'notion_mcp'};
 const blocks=[...new Set(found.map(m=>idKey(m.block)))];
 if(blocks.length!==1||(restBlockId&&idKey(restBlockId)!==blocks[0]))return {status:'ambiguous',source:'notion_mcp',errorCode:'mcp_anchor_block_mismatch'};
 const original=found.map(m=>m.text).join(''),selected=boundedText(original,4000);
 return {status:'exact',source:'notion_mcp',blockId:found[0].block,selectedText:selected,selectedTextTruncated:selected.length<original.length};
}
