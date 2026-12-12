import {env} from 'cloudflare:workers';
import {applyD1Migrations} from 'cloudflare:test';
import {beforeAll,beforeEach,afterEach,it,expect,vi} from 'vitest';
import {Env,NotionEvent} from '../src/types';
import {recordEvent} from '../src/store';
import {parsePlan,MediaPlan} from '../src/media/types';
import {diagramSvg,renderDiagram} from '../src/media/render';
import {publicFetch,imageMime} from '../src/media/network';
import {searchImage} from '../src/media/search';
import {generateImage} from '../src/media/generate';
import {asset,createAsset,stepAsset,completedMedia,clearMedia,assetId} from '../src/media/store';
import {structured,replyFormat} from '../src/ai/contracts';
import {postReply} from '../src/ai/reply';
import {enqueueEvent,processPageOnce,pageKey} from '../src/ai/jobs';
import {CompatibleProvider} from '../src/ai/compatible';
import worker from '../src/index';
import {initializeMedia} from '../src/media/migrate';
const base=env as unknown as Env & {TEST_MIGRATIONS:Parameters<typeof applyD1Migrations>[1]};
const config:Env={...base,AI_PROVIDER:'compatible',AI_BASE_URL:'https://gateway.example/v1',AI_MODEL:'custom',AI_API_KEY:'test-gateway-key',AI_API_PROTOCOL:'chat_completions',AI_JSON_MODE:'json_schema',AI_BILLING_MODE:'subscription',AI_IMAGE_BILLING_MODE:'subscription',AI_MEDIA_ENABLED:'true'};
const PAGE='10000000-0000-4000-8000-000000000003',W='10000000-0000-4000-8000-000000000004',BOT='10000000-0000-4000-8000-000000000005',DISC='10000000-0000-4000-8000-000000000006';
const plan:MediaPlan={kind:'diagram',title:'示意图',query:'',prompt:'',diagram:{width:600,height:400,elements:[{type:'resistor',x1:80,y1:160,x2:400,y2:160,label:'R = 100 Ω'},{type:'wire',x1:400,y1:160,x2:400,y2:320,label:''}]}};
const generation:MediaPlan={kind:'generate',title:'概念图',query:'',prompt:'A conceptual illustration of waves, without engineering symbols.',diagram:null};
let png:Uint8Array;
beforeAll(async()=>{await applyD1Migrations(base.DB,base.TEST_MIGRATIONS);png=await renderDiagram(plan.diagram!)});
beforeEach(async()=>{
 await base.DB.batch(['DELETE FROM ai_media_assets','DELETE FROM ai_generation_results','DELETE FROM ai_test_evidence','DELETE FROM ai_replies','DELETE FROM ai_reservations','DELETE FROM ai_jobs','DELETE FROM deliveries','DELETE FROM events','DELETE FROM ai_discussions','DELETE FROM ai_chapters','DELETE FROM ai_budget','DELETE FROM ai_page_locks',"UPDATE ai_settings SET value='false'"].map(s=>base.DB.prepare(s)));
});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks()});
async function seed(){
 const event:NotionEvent={id:crypto.randomUUID(),type:'comment.created',timestamp:new Date().toISOString(),workspace_id:W,subscription_id:W,integration_id:W,authors:[{id:W,type:'person'}],entity:{id:crypto.randomUUID(),type:'comment'},data:{page_id:PAGE}};
 return recordEvent(config.DB,event);
}
function encode(bytes:Uint8Array){let s='';for(const n of bytes)s+=String.fromCharCode(n);return btoa(s)}
it('renders a real bounded PNG with circuit symbols and rejects unsafe or unbounded diagram input',async()=>{
 expect(imageMime(png)).toBe('image/png');expect(png.length).toBeGreaterThan(1000);
 expect(diagramSvg({...plan.diagram!,elements:[{type:'text',x1:20,y1:60,x2:20,y2:60,label:'<script>&"'}]})).toContain('&lt;script&gt;&amp;&quot;');
 for(const diagram of [{...plan.diagram!,width:100000},{...plan.diagram!,elements:[{...plan.diagram!.elements[0],type:'script'}]},{...plan.diagram!,elements:[{...plan.diagram!.elements[0],label:'中文'}]}])expect(()=>parsePlan({...plan,diagram})).toThrow();
});
it('keeps old text responses valid and degrades invalid media without discarding the answer',()=>{
 expect(structured({id:'r',status:'completed'},JSON.stringify({answer:'答案',summary:'摘要'}))).toMatchObject({answer:'答案',media:null});
 expect(structured({id:'r',status:'completed'},JSON.stringify({answer:'答案',summary:'摘要',media:{kind:'arbitrary-code'}}))).toMatchObject({status:'completed',mediaWarning:'media_invalid_plan'});
 expect(replyFormat(true).schema.required).toContain('media');expect(replyFormat(false).schema.required).not.toContain('media');
});
it('never fetches loopback, arbitrary hosts, redirects or credential-bearing image URLs',async()=>{
 const fn=vi.fn(async(_url:RequestInfo|URL,_init?:RequestInit)=>new Response('',{status:302,headers:{Location:'http://127.0.0.1'}}));vi.stubGlobal('fetch',fn);
 for(const u of ['http://upload.wikimedia.org/file','https://user:secret@upload.wikimedia.org/x','https://127.0.0.1/x','https://evil.example/x'])await expect(publicFetch(u,['upload.wikimedia.org'])).rejects.toMatchObject({code:'media_unsafe_url'});
 expect(fn).not.toHaveBeenCalled();await publicFetch('https://upload.wikimedia.org/x',['upload.wikimedia.org']);expect(fn.mock.calls[0]?.[1]).toMatchObject({redirect:'manual'});
});
it('searches Commons, verifies raster content and retains source, author and license attribution',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  expect(new Headers(init?.headers).has('Authorization')).toBe(false);
  if(String(url).startsWith('https://commons.wikimedia.org/w/api.php'))return Response.json({query:{pages:{'1':{index:1,title:'File:Wave.png',imageinfo:[{thumburl:'https://upload.wikimedia.org/wave.png',descriptionurl:'https://commons.wikimedia.org/wiki/File:Wave.png',extmetadata:{LicenseShortName:{value:'CC BY-SA 4.0'},Artist:{value:'<a>Alice</a>'}}}]}}}});
  return new Response(png);
 }));
 const result=await searchImage({...plan,kind:'search',query:'wave interference',diagram:null});
 expect(result.credit).toContain('Alice');expect(result.credit).toContain('CC BY-SA');expect(result.credit).toContain('https://commons.wikimedia.org/wiki/File:Wave.png');expect(result.mime).toBe('image/png');
});
it('encrypts media checkpoints and reuses a confirmed Notion upload rather than uploading again',async()=>{
 const row=await seed(),id=assetId(row.event_id),upload=crypto.randomUUID();await createAsset(config,id,row.event_id,plan);
 expect((await stepAsset(config,id))?.status).toBe('ready');
 const cipher=await config.DB.prepare('SELECT cipher FROM ai_media_chunks WHERE asset_id=?').bind(id).first<string>('cipher');expect(cipher).not.toContain('iVBOR');
 let creates=0,sends=0;
 vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-notion-token');
  if(String(url).endsWith('/file_uploads')){creates++;return Response.json({id:upload,status:'pending',expiry_time:new Date(Date.now()+3600000).toISOString()})}
  if(String(url).endsWith('/send')){sends++;expect(init?.body).toBeInstanceOf(FormData);return Response.json({id:upload,status:'uploaded'})}
  return Response.json({id:upload,status:'pending'});
 }));
 expect((await stepAsset(config,id))?.status).toBe('upload_created');expect((await stepAsset(config,id))?.status).toBe('uploaded');await stepAsset(config,id);
 expect(creates).toBe(1);expect(sends).toBe(1);expect((await completedMedia(config,id)).attachments).toEqual([upload]);
 await clearMedia(config,id,'reply');expect(await config.DB.prepare('SELECT COUNT(*) n FROM ai_media_chunks').first('n')).toBe(0);expect((await asset(config,id))?.plan_cipher).toBeNull();
});
it('pins generation before sending, charges a bounded reservation and does not regenerate after an unknown outcome',async()=>{
 const row=await seed(),id=assetId(row.event_id);await createAsset(config,id,row.event_id,generation);
 const fn=vi.fn(async()=>{throw new Error('Lost response')});vi.stubGlobal('fetch',fn);
 expect((await stepAsset(config,id))?.status).toBe('needs_review');await stepAsset(config,id);expect(fn).toHaveBeenCalledOnce();
 expect(await config.DB.prepare('SELECT calls FROM ai_budget WHERE bucket=?').bind('total').first('calls')).toBe(1);
 expect(await config.DB.prepare('SELECT state FROM ai_media_reservations').first('state')).toBe('charged');
});
it('enforces image call limits even on the subscription gateway and accepts real base64 PNG output',async()=>{
 const fn=vi.fn(async(_url:RequestInfo|URL,init?:RequestInit)=>{
  expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer test-gateway-key');expect(JSON.parse(String(init?.body))).toMatchObject({n:1,size:'1024x1024',model:'gpt-image-2'});
  return Response.json({data:[{b64_json:encode(png)}]});
 });vi.stubGlobal('fetch',fn);
 const c={...config,AI_IMAGE_DAILY_LIMIT:'1'};
 const a=await seed();await createAsset(c,assetId(a.event_id),a.event_id,generation);expect((await stepAsset(c,assetId(a.event_id)))?.status).toBe('ready');
 const b=await seed();await createAsset(c,assetId(b.event_id),b.event_id,generation);expect((await stepAsset(c,assetId(b.event_id)))?.error_code).toBe('media_budget_exhausted');expect(fn).toHaveBeenCalledOnce();
});
it('refuses unpriced metered image calls and never fetches an arbitrary model-supplied image URL',async()=>{
 const fn=vi.fn(async()=>Response.json({data:[{url:'http://169.254.169.254/secret'}]}));vi.stubGlobal('fetch',fn);
 await expect(generateImage({...config,AI_IMAGE_BILLING_MODE:'metered'},generation)).rejects.toMatchObject({code:'missing_image_price'});expect(fn).not.toHaveBeenCalled();
 await expect(generateImage(config,generation)).rejects.toMatchObject({code:'media_image_payload'});expect(fn).toHaveBeenCalledOnce();
});
it('passes file_upload attachments to the original discussion and rejects unconfirmed attachments',async()=>{
 const upload=crypto.randomUUID();
 vi.stubGlobal('fetch',vi.fn(async(_url:RequestInfo|URL,init?:RequestInit)=>{
  expect(JSON.parse(String(init?.body))).toMatchObject({discussion_id:DISC,attachments:[{type:'file_upload',file_upload_id:upload}]});return Response.json({id:crypto.randomUUID(),discussion_id:DISC,attachments:[{category:'image',file:{url:'https://notion.example/image'}}]});
 }));expect((await postReply(config,DISC,'图解',[upload])).attachments).toHaveLength(1);
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({id:crypto.randomUUID(),discussion_id:DISC})));await expect(postReply(config,DISC,'图解',[upload])).rejects.toMatchObject({ambiguous:true});
});
it('exposes media diagnostics only behind ADMIN_TOKEN',async()=>{
 expect((await worker.fetch(new Request('https://test/admin/ai/media'),config)).status).toBe(401);
 const r=await worker.fetch(new Request('https://test/admin/ai/media',{headers:{Authorization:'Bearer test-admin-secret'}}),config);
 expect(await r.json()).toMatchObject({enabled:true,search_provider:'wikimedia_commons'});
});
it('initializes only the bundled additive migration and is safe to repeat',async()=>{
 expect(await initializeMedia(config)).toMatchObject({initialized:true,migration:'0005_media.sql'});
 expect(await initializeMedia(config)).toMatchObject({initialized:true});
 const noAuth=await worker.fetch(new Request('https://test/admin/ai/media/initialize',{method:'POST',body:'{"confirm_schema":true}'}),config);expect(noAuth.status).toBe(401);
 const bad=await worker.fetch(new Request('https://test/admin/ai/media/initialize',{method:'POST',headers:{Authorization:'Bearer test-admin-secret'},body:'{"sql":"DROP TABLE events"}'}),config);expect(bad.status).toBe(400);
});
it('recovers an accepted upload by its ID after the send response is lost',async()=>{
 const row=await seed(),id=assetId(row.event_id),upload=crypto.randomUUID();await createAsset(config,id,row.event_id,plan);await stepAsset(config,id);
 let sends=0,accepted=false;
 vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL)=>{
  if(String(url).endsWith('/file_uploads'))return Response.json({id:upload,status:'pending'});
  if(String(url).endsWith('/send')){sends++;accepted=true;throw new Error('Lost accepted upload response')}
  return Response.json({id:upload,status:accepted?'uploaded':'pending'});
 }));
 await stepAsset(config,id);await stepAsset(config,id);
 await config.DB.prepare('UPDATE ai_media_assets SET available_at=0 WHERE id=?').bind(id).run();
 expect((await stepAsset(config,id))?.status).toBe('uploaded');expect(sends).toBe(1);
});
it('marks a confirmed pilot reply done and never repeats its Notion write',async()=>{
 const row=await seed(),upload=crypto.randomUUID();let posts=0;
 vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  const path=new URL(String(url)).pathname;
  if(path.startsWith('/v1/pages/'))return Response.json({id:PAGE,parent:{type:'workspace'}});
  if(path==='/v1/users/me')return Response.json({id:BOT});
  if(path==='/v1/comments'&&init?.method==='POST'){posts++;return Response.json({id:W,discussion_id:DISC,attachments:[{category:'image',file:{url:'https://notion.example/image'}}]})}
  if(path.startsWith('/v1/comments/'))return Response.json({id:path.endsWith(W)?W:row.comment_id,discussion_id:DISC,parent:{type:'page_id',page_id:PAGE},created_by:{id:path.endsWith(W)?BOT:W},attachments:path.endsWith(W)?[{category:'image',file:{url:'https://notion.example/image'}}]:[]});
  if(path==='/v1/file_uploads')return Response.json({id:upload,status:'pending'});
  return Response.json({id:upload,status:path.endsWith('/send')?'uploaded':'pending'});
 }));
 const req=()=>new Request('https://test/admin/ai/media/test',{method:'POST',headers:{Authorization:'Bearer test-admin-secret'},body:JSON.stringify({event_id:row.event_id,media:plan,post_reply:true,allow_reply:true})});
 let response:any;
 for(let n=0;n<4;n++)response=await (await worker.fetch(req(),config)).json();
 expect(response).toMatchObject({status:'done',verified:{original_discussion:true,bot_author:true,attachment_count:1}});expect(posts).toBe(1);
});
it('asks the compatible model for an optional media plan without enabling unverified provider-native tools',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(_url:RequestInfo|URL,init?:RequestInit)=>{
  const b=JSON.parse(String(init?.body));expect(b.instructions).toContain('技术原理图优先diagram');expect(b.text.format.schema.required).toContain('media');expect(b.tools).toBeUndefined();
  return Response.json({id:'media_text',status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({answer:'答案',summary:'摘要',media:plan})}]}]});
 }));expect((await new CompatibleProvider({...config,AI_API_PROTOCOL:'responses'}).start('local','question','event')).media?.kind).toBe('diagram');
});
it('runs the persisted media stages before replying once and never regenerates after duplicate delivery',async()=>{
 const row=await seed(),upload=crypto.randomUUID();let starts=0,posts=0;
 vi.stubGlobal('fetch',vi.fn(async(url:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(String(url));
  if(u.hostname==='gateway.example'){starts++;return Response.json({id:'chat_media',choices:[{finish_reason:'stop',message:{content:JSON.stringify({answer:'电路如下，按定义解释。',summary:'本讨论分析电路。',media:plan})}}],usage:{prompt_tokens:1000,completion_tokens:300}})}
  if(u.pathname==='/v1/users/me')return Response.json({id:BOT});
  if(u.pathname.startsWith('/v1/pages/'))return Response.json({id:PAGE,parent:{type:'workspace'}});
  if(u.pathname.startsWith('/v1/comments/'))return Response.json({id:row.comment_id,discussion_id:DISC,parent:{type:'page_id',page_id:PAGE},rich_text:[{plain_text:'画出电路'}],created_by:{id:W},created_time:row.timestamp});
  if(u.pathname==='/v1/comments'&&init?.method==='POST'){posts++;const b=JSON.parse(String(init.body));expect(b.discussion_id).toBe(DISC);expect(b.attachments).toHaveLength(1);return Response.json({id:crypto.randomUUID(),discussion_id:DISC,attachments:[{category:'image',file:{url:'https://notion.example/image'}}]})}
  if(u.pathname==='/v1/comments')return Response.json({results:[],has_more:false});
  if(u.pathname.startsWith('/v1/blocks/'))return Response.json({results:[],has_more:false});
  if(u.pathname==='/v1/file_uploads')return Response.json({id:upload,status:'pending'});
  if(u.pathname.endsWith('/send'))return Response.json({id:upload,status:'uploaded'});
  if(u.pathname.startsWith('/v1/file_uploads/'))return Response.json({id:upload,status:'pending'});
  throw new Error('Unexpected endpoint');
 }));
 await enqueueEvent(config,row,true,false);
 for(let n=0;n<7;n++){await config.DB.prepare('UPDATE ai_jobs SET available_at=0 WHERE event_id=?').bind(row.event_id).run();await processPageOnce(config,pageKey(row))}
 expect(await config.DB.prepare('SELECT status FROM ai_jobs WHERE event_id=?').bind(row.event_id).first('status')).toBe('done');expect(starts).toBe(1);expect(posts).toBe(1);
 await enqueueEvent(config,row,false,false);await processPageOnce(config,pageKey(row));expect(posts).toBe(1);expect(starts).toBe(1);
});
