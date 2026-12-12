import {Env,ServiceError} from '../types';
import {mcpAuthRequest} from './auth';
import sql from '../../migrations/0006_notion_selection.sql';
const json=(value:unknown,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
export async function selectionAdmin(request:Request,env:Env,body?:Record<string,unknown>) {
 const path=new URL(request.url).pathname;
 if(request.method==='POST'&&path==='/admin/ai/notion/initialize'){
  if(body?.confirm_schema!==true)return json({error:'confirm_schema_required'},400);
  const statements=sql.split(';').map(s=>s.trim()).filter(Boolean).map(s=>env.DB.prepare(s));
  if(await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='d1_migrations'").first())statements.push(env.DB.prepare("INSERT INTO d1_migrations(name) SELECT '0006_notion_selection.sql' WHERE NOT EXISTS(SELECT 1 FROM d1_migrations WHERE name='0006_notion_selection.sql')"));
  await env.DB.batch(statements);return json({initialized:true,migration:'0006_notion_selection.sql'});
 }
 if(request.method==='GET'&&path==='/admin/ai/notion'){
  let connection:unknown={status:'disabled',authorized:false};
  if(env.NOTION_MCP_TOKEN)connection={status:'secret_configured',authorized:true};
  else if(env.NOTION_MCP_OAUTH_ENABLED==='true'){
   try{const response=await mcpAuthRequest(env,'/status');connection=await response.json()}catch{connection={status:'setup_required',authorized:false}}
  }
  return json({selection_enabled:env.NOTION_SELECTION_ENABLED==='true',oauth_enabled:env.NOTION_MCP_OAUTH_ENABLED==='true',credential_storage:env.NOTION_MCP_TOKEN?'cloudflare_secret':'encrypted_d1',connection});
 }
 if(request.method==='POST'&&path==='/admin/ai/notion/connect'){
  if(body?.confirm_connect!==true)return json({error:'confirm_connect_required'},400);
  return mcpAuthRequest(env,'/start');
 }
 if(request.method==='POST'&&path==='/admin/ai/notion/disconnect'){
  if(body?.confirm_disconnect!==true)return json({error:'confirm_disconnect_required'},400);
  return mcpAuthRequest(env,'/disconnect');
 }
 return json({error:'not_found'},404);
}
/** Public OAuth callback: PKCE, expiring one-use state, no credential disclosure. */
export async function selectionCallback(request:Request,env:Env) {
 const u=new URL(request.url);
 const headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",'Content-Type':'text/plain; charset=utf-8'};
 if(request.method!=='GET')return new Response('Method not allowed',{status:405,headers});
 if(u.origin!==env.NOTION_MCP_PUBLIC_URL)return new Response('Invalid callback origin',{status:400,headers});
 try{
  const response=await mcpAuthRequest(env,'/callback',{state:u.searchParams.get('state'),code:u.searchParams.get('code'),issuer:u.searchParams.get('iss'),error:u.searchParams.get('error')});
  const result=await response.json<{error?:string}>();
  if(!response.ok)return new Response('Notion 授权未完成或链接已过期。请回到管理面板重新生成授权链接。',{status:response.status,headers});
  return new Response('Notion 选区读取授权已完成。请关闭此标签页，返回学习助手管理面板点击“刷新”。',{headers});
 }catch(error){return new Response(error instanceof ServiceError?'Notion 授权服务尚未配置。':'Notion 授权暂时失败。请回到管理面板重新连接。',{status:503,headers})}
}
