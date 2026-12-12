import {ServiceError} from '../types';
import {readBody} from '../security';
const ENDPOINT='https://mcp.notion.com/mcp';
const MAX_RESPONSE=1024*1024;
/** Read-only MCP transport: fixed origin, bounded JSON/SSE, no arbitrary tools. */
export async function fetchDiscussionPage(pageId:string,accessToken:string):Promise<string> {
 const signal=AbortSignal.timeout(15000);
 let session:string|undefined,id=0,version='2025-03-26';
 async function rpc(method:string,params:unknown,notification=false):Promise<any> {
  const requestId=notification?undefined:++id;
  const response=await fetch(ENDPOINT,{method:'POST',redirect:'manual',signal,
   headers:{Authorization:`Bearer ${accessToken}`,'Content-Type':'application/json',Accept:'application/json, text/event-stream',...(session?{'Mcp-Session-Id':session}:{}),...(method!=='initialize'?{'MCP-Protocol-Version':version}:{})},
   body:JSON.stringify({jsonrpc:'2.0',...(requestId?{id:requestId}:{}),method,params})});
  if(!response.ok){await response.body?.cancel();throw new ServiceError(response.status===401?'mcp_reauthorization_required':'mcp_http_'+response.status,'Official Notion MCP request failed')}
  const returnedSession=response.headers.get('Mcp-Session-Id');
  if(returnedSession){if(returnedSession.length>512||/[\r\n]/.test(returnedSession))throw new ServiceError('mcp_invalid_response','Invalid MCP session');session=returnedSession;}
  if(notification){await response.body?.cancel();return;}
  const messages:unknown[]=[];
  try{
   if(response.headers.get('Content-Type')?.includes('text/event-stream')){
    const reader=response.body?.getReader();if(!reader)throw new Error();
    let bytes=0,pending='',matched=false;const decoder=new TextDecoder();
    try{
     while(!matched){
      const {done,value}=await reader.read();if(done)break;
      bytes+=value.byteLength;if(bytes>MAX_RESPONSE)throw new RangeError();
      pending+=decoder.decode(value,{stream:true});pending=pending.replaceAll('\r\n','\n');
      let split:number;
      while((split=pending.indexOf('\n\n'))>=0){
       const event=pending.slice(0,split);pending=pending.slice(split+2);
       const data=event.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
       if(data){const message=JSON.parse(data);if(message?.id===requestId){messages.push(message);matched=true;break;}}
      }
     }
    }finally{await reader.cancel();reader.releaseLock();}
   }else messages.push(JSON.parse(new TextDecoder().decode(await readBody(new Request('https://parse.internal',{method:'POST',body:response.body}),MAX_RESPONSE))));
  }catch{throw new ServiceError('mcp_invalid_response','MCP returned invalid bounded JSON/SSE')}
  const message=messages.find((m:any)=>m?.id===requestId&&m?.jsonrpc==='2.0') as any;
  if(!message||message.error)throw new ServiceError('mcp_rpc_error','Notion MCP could not complete the read-only request');
  return message.result;
 }
 try{
  const init=await rpc('initialize',{protocolVersion:version,capabilities:{},clientInfo:{name:'notion-study-selection',version:'1.0.0'}});
  if(typeof init?.protocolVersion!=='string'||!/^20\d\d-\d\d-\d\d$/.test(init.protocolVersion))throw new ServiceError('mcp_invalid_response','MCP did not negotiate a protocol version');
  version=init.protocolVersion;
  await rpc('notifications/initialized',{},true);
  const tools=await rpc('tools/list',{});
  const tool=tools?.tools?.find((t:any)=>['notion-fetch','fetch'].includes(t?.name)&&t.inputSchema?.properties?.include_discussions);
  if(!tool)throw new ServiceError('mcp_discussions_unavailable','Official fetch tool does not expose discussion markers');
  const result=await rpc('tools/call',{name:tool.name,arguments:{id:pageId,include_discussions:true}});
  if(result?.isError)throw new ServiceError('mcp_fetch_error','Notion MCP could not read the allowed page');
  if(typeof result?.structuredContent?.text==='string')return result.structuredContent.text;
  if(!Array.isArray(result?.content))throw new ServiceError('mcp_invalid_response','MCP fetch did not return readable page content');
  const fragments:string[]=[];
  for(const item of result.content){
   if(item?.type!=='text'||typeof item.text!=='string')continue;
   try{const parsed=JSON.parse(item.text);if(typeof parsed?.text==='string'){fragments.push(parsed.text);continue}}catch{}
   fragments.push(item.text);
  }
  if(!fragments.length)throw new ServiceError('mcp_invalid_response','MCP fetch did not return readable page content');
  return fragments.join('\n');
 }finally{
  if(session)try{await fetch(ENDPOINT,{method:'DELETE',headers:{Authorization:`Bearer ${accessToken}`,'Mcp-Session-Id':session,'MCP-Protocol-Version':version},redirect:'manual',signal:AbortSignal.timeout(1500)}).then(r=>r.body?.cancel())}catch{}
 }
}
