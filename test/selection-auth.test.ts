import {env} from 'cloudflare:workers';
import {applyD1Migrations} from 'cloudflare:test';
import {beforeAll,beforeEach,afterEach,it,expect,vi} from 'vitest';
import {Env} from '../src/types';
import {mcpAuthRequest} from '../src/selection/auth';
import {decryptToken} from '../src/security';
import worker from '../src/index';
const cfg=env as unknown as Env & {TEST_MIGRATIONS:Parameters<typeof applyD1Migrations>[1]};
let exchanges=0,refreshes=0;
beforeAll(async()=>applyD1Migrations(cfg.DB,cfg.TEST_MIGRATIONS));
beforeEach(async()=>{
 await cfg.DB.prepare("UPDATE notion_mcp_auth SET client_id=NULL,status='disconnected',token_cipher=NULL,expires_at=0,verifier_cipher=NULL,state_hash=NULL,pending_until=0,error_code=NULL").run();exchanges=refreshes=0;
});
afterEach(()=>vi.unstubAllGlobals());
function mock(failRefresh=false){
 const fn=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  expect(init?.redirect).toBe('manual');
  if(String(input)==='https://mcp.notion.com/register'){
   expect(JSON.parse(String(init?.body))).toMatchObject({token_endpoint_auth_method:'none',redirect_uris:[cfg.NOTION_MCP_PUBLIC_URL+'/notion/mcp/callback']});return Response.json({client_id:'test-public-client'});
  }
  expect(String(input)).toBe('https://mcp.notion.com/token');
  const params=new URLSearchParams(String(init?.body));expect(params.get('client_id')).toBe('test-public-client');
  if(params.get('grant_type')==='authorization_code'){
   exchanges++;expect(params.get('code_verifier')?.length).toBe(64);return Response.json({access_token:'access-initial-secret',refresh_token:'refresh-initial-secret',expires_in:3600});
  }
  refreshes++;expect(params.get('refresh_token')).toBe('refresh-initial-secret');
  if(failRefresh)throw new Error('lost rotating response');
  return Response.json({access_token:'access-rotated-secret',refresh_token:'refresh-rotated-secret',expires_in:3600});
 });vi.stubGlobal('fetch',fn);return fn;
}
async function start(){const response=await mcpAuthRequest(cfg,'/start');expect(response.status).toBe(200);const body=await response.json<any>();return new URL(body.authorization_url);}
async function connect(){const u=await start();const response=await mcpAuthRequest(cfg,'/callback',{state:u.searchParams.get('state'),code:'private-auth-code',issuer:'https://mcp.notion.com'});expect(await response.json()).toEqual({connected:true});return u;}
it('creates a fixed-origin S256 PKCE link, encrypts the verifier, and refuses mismatched, expired or replayed states',async()=>{
 mock();const u=await start();expect(u.origin).toBe('https://mcp.notion.com');expect(u.searchParams.get('code_challenge_method')).toBe('S256');
 const stored=await cfg.DB.prepare('SELECT * FROM notion_mcp_auth').first<any>();expect(stored.state_hash).not.toBe(u.searchParams.get('state'));
 expect(await decryptToken(stored.verifier_cipher,cfg.CONTENT_ENCRYPTION_KEY!)).toHaveLength(64);
 expect((await mcpAuthRequest(cfg,'/callback',{state:'wrong',code:'x'})).status).toBe(400);expect(exchanges).toBe(0);
 expect((await mcpAuthRequest(cfg,'/callback',{state:u.searchParams.get('state'),code:'x',issuer:'https://evil.example'})).status).toBe(400);
 await cfg.DB.prepare('UPDATE notion_mcp_auth SET pending_until=0').run();expect((await mcpAuthRequest(cfg,'/callback',{state:u.searchParams.get('state'),code:'x'})).status).toBe(400);
 const valid=await connect();expect((await mcpAuthRequest(cfg,'/callback',{state:valid.searchParams.get('state'),code:'x'})).status).toBe(400);expect(exchanges).toBe(1);
});
it('persists only encrypted credentials and never discloses them through status or public callback errors',async()=>{
 mock();await connect();const row=await cfg.DB.prepare('SELECT * FROM notion_mcp_auth').first<any>();expect(JSON.stringify(row)).not.toContain('initial-secret');expect(row.verifier_cipher).toBeNull();
 const status=await (await mcpAuthRequest(cfg,'/status')).json<any>();expect(status).toMatchObject({authorized:true,status:'connected'});expect(JSON.stringify(status)).not.toContain('secret');expect(status.token_cipher).toBeUndefined();
 const response=await worker.fetch(new Request(cfg.NOTION_MCP_PUBLIC_URL+'/notion/mcp/callback?state=wrong&code=private-do-not-echo'),cfg);expect(response.status).toBe(400);expect(await response.text()).not.toContain('private-do-not-echo');
});
it('serializes simultaneous refreshes and stores both new tokens atomically before returning either request',async()=>{
 mock();await connect();await cfg.DB.prepare('UPDATE notion_mcp_auth SET expires_at=0').run();
 const responses=await Promise.all([mcpAuthRequest(cfg,'/token'),mcpAuthRequest(cfg,'/token')]);
 for(const response of responses)expect(await response.json()).toEqual({access_token:'access-rotated-secret'});
 expect(refreshes).toBe(1);
 const row=await cfg.DB.prepare('SELECT * FROM notion_mcp_auth').first<any>();expect(row.status).toBe('connected');
 expect(JSON.parse(await decryptToken(row.token_cipher,cfg.CONTENT_ENCRYPTION_KEY!))).toMatchObject({refresh_token:'refresh-rotated-secret'});
});
it('does not retry a rotating refresh with an unknown outcome or an interrupted checkpoint',async()=>{
 mock(true);await connect();await cfg.DB.prepare('UPDATE notion_mcp_auth SET expires_at=0').run();
 expect((await mcpAuthRequest(cfg,'/token')).status).toBe(409);expect((await mcpAuthRequest(cfg,'/token')).status).toBe(409);expect(refreshes).toBe(1);
 await cfg.DB.prepare("UPDATE notion_mcp_auth SET status='refreshing'").run();expect(await (await mcpAuthRequest(cfg,'/token')).json()).toEqual({error:'mcp_refresh_unknown'});expect(refreshes).toBe(1);
});
it('allows explicit disconnect and requires admin authentication for connection, selection and schema operations',async()=>{
 mock();await connect();expect(await (await mcpAuthRequest(cfg,'/disconnect')).json()).toEqual({disconnected:true});
 expect(await cfg.DB.prepare('SELECT token_cipher,verifier_cipher,state_hash FROM notion_mcp_auth').first()).toEqual({token_cipher:null,verifier_cipher:null,state_hash:null});
 for(const path of ['/admin/ai/notion','/admin/ai/notion/connect','/admin/ai/notion/disconnect','/admin/ai/notion/initialize'])expect((await worker.fetch(new Request('https://worker.example'+path,{method:path.endsWith('notion')?'GET':'POST',body:path.endsWith('notion')?undefined:'{}'}),cfg)).status).toBe(401);
});
