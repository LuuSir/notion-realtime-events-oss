import {DurableObject} from 'cloudflare:workers';
import {Env,ServiceError} from '../types';
import {digest,encryptToken,decryptToken,randomSecret,secureEqual,readBody} from '../security';
interface AuthRow {client_id:string|null;status:string;token_cipher:string|null;expires_at:number;verifier_cipher:string|null;state_hash:string|null;pending_until:number;error_code:string|null;updated_at:number}
interface Tokens {access_token:string;refresh_token:string;expires_in:number}
const ORIGIN='https://mcp.notion.com';
const json=(value:unknown,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
function publicUrl(env:Env) {
 let u:URL;try{u=new URL(env.NOTION_MCP_PUBLIC_URL??'')}catch{throw new ServiceError('mcp_public_url_missing','Configure the Worker HTTPS origin for OAuth')}
 if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.pathname!=='/')throw new ServiceError('mcp_invalid_public_url','MCP OAuth requires a fixed HTTPS Worker origin');
 return u.origin;
}
async function upstream(path:string,body:BodyInit,type='application/x-www-form-urlencoded') {
 let response:Response;
 try{response=await fetch(ORIGIN+path,{method:'POST',headers:{'Content-Type':type,Accept:'application/json'},body,redirect:'manual',signal:AbortSignal.timeout(8000)})}
 catch{throw new ServiceError('mcp_oauth_network','Notion authorization request did not complete; reconnect before retrying')}
 const raw=await readBody(new Request('https://parse.internal',{method:'POST',body:response.body}),65536);
 if(!response.ok)throw new ServiceError('mcp_oauth_rejected','Notion rejected authorization or token refresh; reconnect');
 try{return JSON.parse(new TextDecoder().decode(raw))}catch{throw new ServiceError('mcp_oauth_response','Notion returned invalid authorization JSON')}
}
function tokens(value:any):Tokens {
 if(!value||typeof value.access_token!=='string'||typeof value.refresh_token!=='string'||!value.access_token||!value.refresh_token||value.access_token.length>16000||value.refresh_token.length>16000||!Number.isFinite(value.expires_in)||value.expires_in<=0||value.expires_in>31*86400)throw new ServiceError('mcp_oauth_response','Notion did not return bounded access and refresh credentials with an expiry');
 return {access_token:value.access_token,refresh_token:value.refresh_token,expires_in:value.expires_in};
}
/** A single DO serializes refreshes; every rotated credential is encrypted in D1. */
export class NotionMcpAuth extends DurableObject<Env> {
 async fetch(request:Request):Promise<Response> {
  return this.ctx.blockConcurrencyWhile(async()=>{
   try{
    if(request.method!=='POST')return json({error:'method_not_allowed'},405);
    const path=new URL(request.url).pathname;
    if(this.env.NOTION_MCP_OAUTH_ENABLED!=='true')return json({error:'mcp_oauth_disabled'},409);
    if(!this.env.CONTENT_ENCRYPTION_KEY)throw new ServiceError('missing_content_key','Content encryption Secret is required for MCP OAuth');
    const row=await this.env.DB.prepare('SELECT * FROM notion_mcp_auth WHERE singleton=1').first<AuthRow>();
    if(!row)return json({error:'mcp_schema_required'},409);
    const save=async(values:Record<string,string|number|null>)=>{
     const entries=Object.entries({...values,updated_at:Date.now()});
     await this.env.DB.prepare(`UPDATE notion_mcp_auth SET ${entries.map(([k])=>k+'=?').join(',')} WHERE singleton=1`).bind(...entries.map(([,v])=>v)).run();
    };
    const key=this.env.CONTENT_ENCRYPTION_KEY;
    if(path==='/status')return json({status:row.status,expires_at:row.expires_at||null,pending_until:row.pending_until||null,error_code:row.error_code,authorized:!!row.token_cipher&&row.status==='connected'});
    if(path==='/disconnect'){
     await save({status:'disconnected',token_cipher:null,expires_at:0,verifier_cipher:null,state_hash:null,pending_until:0,error_code:null});
     return json({disconnected:true});
    }
    if(path==='/start'){
     const origin=publicUrl(this.env),redirect=origin+'/notion/mcp/callback';
     let clientId=row.client_id;
     if(!clientId){
      const registration=await upstream('/register',JSON.stringify({client_name:'Notion Study Bridge Selection',client_uri:origin+'/admin',redirect_uris:[redirect],grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'}),'application/json');
      if(typeof registration.client_id!=='string'||!registration.client_id||registration.client_id.length>2048)throw new ServiceError('mcp_registration_failed','Notion did not register the public OAuth client');
      clientId=registration.client_id;
      await save({client_id:clientId});
     }
     const verifier=randomSecret(),state=randomSecret(),challenge=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier));
     const challenge64=btoa(String.fromCharCode(...new Uint8Array(challenge))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
     await save({status:'pending',verifier_cipher:await encryptToken(verifier,key),state_hash:await digest(state),pending_until:Date.now()+10*60*1000,error_code:null});
     const url=new URL(ORIGIN+'/authorize');
     for(const [k,v] of Object.entries({response_type:'code',client_id:clientId!,redirect_uri:redirect,code_challenge:challenge64,code_challenge_method:'S256',state,scope:'default',resource:ORIGIN+'/mcp'}))url.searchParams.set(k,v);
     return json({authorization_url:url.href,expires_in:600});
    }
    if(path==='/callback'){
     const body=await request.json<{state?:string;code?:string;issuer?:string;error?:string}>();
     if(!row.state_hash||!row.verifier_cipher||row.pending_until<Date.now()||typeof body.state!=='string'||body.state.length>512||!await secureEqual(row.state_hash,await digest(body.state))||(body.issuer&&body.issuer!==ORIGIN))return json({error:'mcp_invalid_or_expired_state'},400);
     if(body.error){await save({status:'reauthorization_required',verifier_cipher:null,state_hash:null,pending_until:0,error_code:'mcp_authorization_denied'});return json({error:'mcp_authorization_denied'},409)}
     if(typeof body.code!=='string'||!body.code||body.code.length>8192)return json({error:'mcp_code_required'},400);
     const verifier=await decryptToken(row.verifier_cipher,key);
     // Consume the state before exchanging: an unknown exchange is never replayed.
     await save({status:'exchanging',verifier_cipher:null,state_hash:null,pending_until:0});
     try{
      const result=tokens(await upstream('/token',new URLSearchParams({grant_type:'authorization_code',code:body.code,client_id:row.client_id!,redirect_uri:publicUrl(this.env)+'/notion/mcp/callback',code_verifier:verifier,resource:ORIGIN+'/mcp'})));
      await save({status:'connected',token_cipher:await encryptToken(JSON.stringify(result),key),expires_at:Date.now()+result.expires_in*1000,error_code:null});
      return json({connected:true});
     }catch(error){await save({status:'reauthorization_required',error_code:error instanceof ServiceError?error.code:'mcp_exchange_unknown'});throw error}
    }
    if(path==='/token'){
     if(!row.token_cipher||!['connected','pending'].includes(row.status))return json({error:row.status==='refreshing'?'mcp_refresh_unknown':'mcp_authorization_required'},409);
     const old=JSON.parse(await decryptToken(row.token_cipher,key)) as Tokens;
     if(row.expires_at>Date.now()+60000)return json({access_token:old.access_token});
     if(row.status==='pending')return json({error:'mcp_authorization_pending'},409);
     // Persist an uncertainty checkpoint before a rotating network write.
     await save({status:'refreshing'});
     try{
      const result=tokens(await upstream('/token',new URLSearchParams({grant_type:'refresh_token',refresh_token:old.refresh_token,client_id:row.client_id!,resource:ORIGIN+'/mcp'})));
      await save({status:'connected',token_cipher:await encryptToken(JSON.stringify(result),key),expires_at:Date.now()+result.expires_in*1000,error_code:null});
      return json({access_token:result.access_token});
     }catch(error){await save({status:'reauthorization_required',error_code:error instanceof ServiceError?error.code:'mcp_refresh_unknown'});throw error}
    }
    return json({error:'not_found'},404);
   }catch(error){
    if(error instanceof ServiceError)return json({error:error.code},409);
    return json({error:'mcp_auth_unavailable'},503);
   }
  });
 }
}
export async function mcpAuthRequest(env:Env,path:string,body:unknown={}) {
 if(!env.NOTION_MCP_AUTH)throw new ServiceError('mcp_auth_not_configured','MCP authorization binding is not configured');
 return env.NOTION_MCP_AUTH.get(env.NOTION_MCP_AUTH.idFromName('singleton')).fetch('https://notion-auth.internal'+path,{method:'POST',body:JSON.stringify(body)});
}
export async function selectionAccessToken(env:Env):Promise<string|undefined> {
 if(env.NOTION_MCP_TOKEN)return env.NOTION_MCP_TOKEN;
 if(env.NOTION_MCP_OAUTH_ENABLED!=='true'||!env.NOTION_MCP_AUTH)return undefined;
 const response=await mcpAuthRequest(env,'/token'),body=await response.json<{access_token?:string;error?:string}>();
 if(!response.ok)throw new ServiceError(body.error??'mcp_authorization_required','Notion MCP needs authorization');
 return body.access_token;
}
