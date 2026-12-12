import {env} from 'cloudflare:workers';
import {applyD1Migrations} from 'cloudflare:test';
import {beforeAll,afterEach,it,expect,vi} from 'vitest';
import {Env,TriggerContext} from '../src/types';
import {parseAnchor} from '../src/selection/parse';
import {fetchDiscussionPage} from '../src/selection/mcp';
import {readAnchor} from '../src/selection/read';
import {NotionClient,buildContext} from '../src/notion';
import {modelInput,tutorInstructions} from '../src/ai/context';
import worker from '../src/index';
const base=env as unknown as Env & {TEST_MIGRATIONS:Parameters<typeof applyD1Migrations>[1]};
const PAGE='10000000-0000-4000-8000-000000000003',BLOCK='10000000-0000-4000-8000-000000000008',DISC='10000000-0000-4000-8000-000000000006';
const url=`discussion://${PAGE}/${BLOCK}/${DISC}`;
const mark=(text:string,link=url)=>`<page><content>负载的重要指标——<span discussion-urls="${link}">${text}</span></content></page>`;
const config:Env={...base,NOTION_SELECTION_ENABLED:'true',NOTION_MCP_OAUTH_ENABLED:'false',NOTION_MCP_TOKEN:'test-official-mcp-secret'};
beforeAll(async()=>applyD1Migrations(base.DB,base.TEST_MIGRATIONS));
afterEach(()=>vi.unstubAllGlobals());
it('reads exact discussion-linked words instead of the rest of a block or abbreviated preview',()=>{
 const result=parseAnchor(mark('VSWR'),PAGE,DISC);expect(result).toMatchObject({status:'exact',selectedText:'VSWR',blockId:BLOCK});
 expect(parseAnchor(`<page-discussions text-context="wrong...preview"/><content><span discussion-urls="${url}">50Ω <b>输出</b> &amp; <code>R</code></span></content>`,PAGE,DISC).selectedText).toBe('50Ω 输出 & R');
});
it('rejects unrelated page/discussion IDs and never treats code examples or previews as actual selections',()=>{
 expect(parseAnchor(mark('other',url.replace(PAGE,DISC)),PAGE,DISC).status).toBe('not_found');
 expect(parseAnchor(mark('other',url.replace(DISC,BLOCK)),PAGE,DISC).status).toBe('not_found');
 expect(parseAnchor(`<discussion text-context="VSWR"/>`,PAGE,DISC).status).toBe('not_found');
 for(const code of ['```html\n'+mark('fake')+'\n```','`'+mark('fake')+'`','<content><pre>'+mark('fake')+'</pre></content>'])expect(parseAnchor(code,PAGE,DISC).status).toBe('not_found');
});
it('flags block mismatches and bounds long selections without claiming they are complete',()=>{
 expect(parseAnchor(mark('VSWR'),PAGE,DISC,PAGE)).toMatchObject({status:'ambiguous'});
 const long=parseAnchor(mark('阻抗'.repeat(3000)),PAGE,DISC);expect(long.selectedTextTruncated).toBe(true);expect(new TextEncoder().encode(long.selectedText).length).toBeLessThanOrEqual(4000);
 expect(parseAnchor(mark('A')+mark('B',url.replace(BLOCK,PAGE)),PAGE,DISC).status).toBe('ambiguous');
});
function mcpMock(sse=false){
 const methods:string[]=[];
 const fn=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  expect(String(input)).toBe('https://mcp.notion.com/mcp');expect(init?.redirect).toBe('manual');
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-official-mcp-secret');
  if(init?.method==='DELETE')return new Response(null,{status:204});
  const b=JSON.parse(String(init?.body));methods.push(b.method);
  if(b.method==='notifications/initialized')return new Response(null,{status:202});
  const result=b.method==='initialize'?{protocolVersion:'2025-03-26'}:b.method==='tools/list'?{tools:[{name:'notion-update-page',inputSchema:{}},{name:'notion-fetch',inputSchema:{properties:{include_discussions:{type:'boolean'}}}}]}:(()=>{
   expect(b.params).toEqual({name:'notion-fetch',arguments:{id:PAGE,include_discussions:true}});
   return {content:[{type:'text',text:JSON.stringify({text:mark('VSWR')})}]};
  })();
  const reply={jsonrpc:'2.0',id:b.id,result};
  return sse?new Response('event: message\ndata: '+JSON.stringify(reply)+'\n\n',{headers:{'Content-Type':'text/event-stream','Mcp-Session-Id':'session-test'}}):Response.json(reply,{headers:{'Mcp-Session-Id':'session-test'}});
 });vi.stubGlobal('fetch',fn);return {fn,methods};
}
it.each([false,true])('reads official MCP via bounded JSON/SSE (%s), negotiates a session and calls only the read tool',async sse=>{
 const {methods}=mcpMock(sse);expect(await fetchDiscussionPage(PAGE,config.NOTION_MCP_TOKEN!)).toBe(mark('VSWR'));
 expect(methods).toEqual(['initialize','notifications/initialized','tools/list','tools/call']);
});
it('does not follow MCP redirects or mistake authorization failures for empty selections',async()=>{
 const fn=vi.fn(async()=>new Response(null,{status:302,headers:{Location:'https://evil.example'}}));vi.stubGlobal('fetch',fn);
 await expect(fetchDiscussionPage(PAGE,'key')).rejects.toMatchObject({code:'mcp_http_302'});expect(fn).toHaveBeenCalledOnce();
 vi.stubGlobal('fetch',vi.fn(async()=>new Response(null,{status:401})));
 expect(await readAnchor(config,new NotionClient(config),PAGE,DISC)).toMatchObject({status:'unavailable',errorCode:'mcp_reauthorization_required'});
});
it('marks absent credentials explicitly and distinguishes a REST block fallback from exact selected text',async()=>{
 const missing={...config,NOTION_MCP_TOKEN:undefined};const fn=vi.fn(async()=>Response.json({id:BLOCK,type:'paragraph',paragraph:{rich_text:[{plain_text:'这是包含很多句话的完整块。'}]},parent:{type:'page_id',page_id:PAGE}}));vi.stubGlobal('fetch',fn);
 expect(await readAnchor(missing,new NotionClient(missing),PAGE,DISC)).toMatchObject({status:'not_configured'});expect(fn).not.toHaveBeenCalled();
 expect(await readAnchor(missing,new NotionClient(missing),PAGE,DISC,BLOCK)).toMatchObject({status:'block_only',blockText:'这是包含很多句话的完整块。'});
});
it('prioritizes selected text over a long note excerpt while keeping the model input bounded',()=>{
 const ctx:TriggerContext={eventId:DISC,eventType:'comment.created',workspaceId:PAGE,pageId:PAGE,commentId:BLOCK,discussionId:DISC,commentText:'这里是什么意思？',pageText:'全篇笔记'.repeat(3000),eventTime:new Date().toISOString(),idempotencyKey:DISC,commentAnchor:{status:'exact',source:'notion_mcp',blockId:BLOCK,selectedText:'VSWR'}};
 const input=modelInput(ctx,'',config),parsed=JSON.parse(input);
 expect(parsed.comment_anchor).toMatchObject({status:'exact',selected_text:'VSWR'});expect(parsed.note_excerpt_truncated).toBe(true);expect(new TextEncoder().encode(input).length).toBeLessThanOrEqual(12000);
 expect(tutorInstructions(config)).toContain('不能当作精确选区');
 const narrow=JSON.parse(modelInput({...ctx,commentAnchor:{status:'exact',source:'notion_mcp',selectedText:'原句'.repeat(2000)}},'',{...config,AI_MAX_INPUT_BYTES:'2000'}));
 expect(narrow.comment_anchor.selected_text_truncated).toBe(true);expect(new TextEncoder().encode(JSON.stringify(narrow)).length).toBeLessThanOrEqual(2000);
});
it('finishes an SSE reply immediately and cancels the stream even when the server keeps it open',async()=>{
 let cancelled=0;
 vi.stubGlobal('fetch',vi.fn(async(_input:RequestInfo|URL,init?:RequestInit)=>{
  if(init?.method==='DELETE')return new Response(null,{status:204});
  const b=JSON.parse(String(init?.body));if(b.method==='notifications/initialized')return new Response(null,{status:202});
  const result=b.method==='initialize'?{protocolVersion:'2025-03-26'}:b.method==='tools/list'?{tools:[{name:'fetch',inputSchema:{properties:{include_discussions:{type:'boolean'}}}}]}:{structuredContent:{text:mark('VSWR')}};
  const stream=new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode('data: '+JSON.stringify({jsonrpc:'2.0',id:b.id,result})+'\n\n'))},cancel(){cancelled++}});
  return new Response(stream,{headers:{'Content-Type':'text/event-stream','Mcp-Session-Id':'session-open'}});
 }));
 expect(await fetchDiscussionPage(PAGE,'key')).toBe(mark('VSWR'));expect(cancelled).toBe(3);
});
it('does not query MCP for out-of-scope pages or bot events, and protects the selection diagnostic endpoint',async()=>{
 const fn=vi.fn(async()=>{throw new Error('No remote read expected')});vi.stubGlobal('fetch',fn);
 const event:any={event_id:DISC,event_type:'comment.created',workspace_id:PAGE,page_id:PAGE,comment_id:BLOCK,authors_json:JSON.stringify([{id:BLOCK,type:'bot'}]),timestamp:new Date().toISOString()};
 expect(await buildContext(event,config)).toBe('bot');
 expect(await buildContext({...event,authors_json:'[]'}, {...config,ALLOWED_PAGE_IDS:'',ALLOWED_DATABASE_IDS:''})).toBe('out_of_scope');expect(fn).not.toHaveBeenCalled();
 expect((await worker.fetch(new Request('https://worker.example/admin/ai/selection/'+DISC),config)).status).toBe(401);
});
