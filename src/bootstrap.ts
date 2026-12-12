import {Env} from './types';
import {decryptToken,digest,encryptToken,randomSecret,secureEqual} from './security';
interface BootstrapRow {nonce_hash:string|null;expires_at:number;encrypted_token:string|null;closed:number}
const json = (data: unknown, status=200) => Response.json(data,{status,headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
async function row(env:Env) {return env.DB.prepare('SELECT * FROM bootstrap WHERE singleton=1').first<BootstrapRow>()}
export async function adminBootstrap(request:Request,env:Env):Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path.endsWith('/close') && request.method==='POST') {
    await env.DB.prepare('UPDATE bootstrap SET closed=1,nonce_hash=NULL,encrypted_token=NULL,expires_at=0 WHERE singleton=1').run();
    return json({closed:true});
  }
  if (env.NOTION_VERIFICATION_TOKEN) {
    await env.DB.prepare('UPDATE bootstrap SET closed=1,nonce_hash=NULL,encrypted_token=NULL,expires_at=0 WHERE singleton=1 AND (closed=0 OR encrypted_token IS NOT NULL)').run();
    return json({error:'bootstrap_closed'},410);
  }
  if (!env.BOOTSTRAP_ENCRYPTION_KEY) return json({error:'bootstrap_not_configured'},503);
  if (path.endsWith('/open') && request.method==='POST') {
    const nonce=randomSecret();const expires=Date.now()+10*60*1000;
    await env.DB.prepare('UPDATE bootstrap SET nonce_hash=?,expires_at=?,encrypted_token=NULL,closed=0 WHERE singleton=1').bind(await digest(nonce),expires).run();
    const url=new URL('/webhooks/notion',request.url);url.searchParams.set('setup',nonce);
    return json({delivery_url:url.href,expires_at:new Date(expires).toISOString()});
  }
  if (path==='/admin/bootstrap' && request.method==='GET') {
    const state=await row(env);
    if (!state || state.closed || state.expires_at<Date.now()) return json({error:'bootstrap_closed_or_expired'},410);
    if (!state.encrypted_token) return json({status:'waiting_for_notion'},202);
    return json({verification_token:await decryptToken(state.encrypted_token,env.BOOTSTRAP_ENCRYPTION_KEY)});
  }
  return json({error:'not_found'},404);
}
export async function captureVerification(request:Request,env:Env,body:unknown):Promise<Response> {
  if (env.NOTION_VERIFICATION_TOKEN) return json({error:'bootstrap_closed'},410);
  if (!env.BOOTSTRAP_ENCRYPTION_KEY) return json({error:'bootstrap_not_configured'},503);
  const nonce=new URL(request.url).searchParams.get('setup');const state=await row(env);
  if (!nonce || !state || state.closed || state.expires_at<Date.now() || !state.nonce_hash || !await secureEqual(state.nonce_hash,await digest(nonce))) return json({error:'bootstrap_not_open'},403);
  const token=(body as {verification_token?:unknown})?.verification_token;
  if (typeof token!=='string' || token.length<16 || token.length>512 || Object.keys(body as object).length!==1) return json({error:'invalid_verification'},400);
  const cipher=await encryptToken(token,env.BOOTSTRAP_ENCRYPTION_KEY);
  const result=await env.DB.prepare('UPDATE bootstrap SET encrypted_token=? WHERE singleton=1 AND encrypted_token IS NULL AND closed=0 AND expires_at>? AND nonce_hash=?').bind(cipher,Date.now(),state.nonce_hash).run();
  // First request wins: later public requests cannot replace the staged verification token.
  if (!result.meta.changes) return json({error:'verification_already_received'},409);
  return json({received:true});
}
