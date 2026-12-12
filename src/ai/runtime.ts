import {Env,ServiceError} from '../types';
import {aiConfig,profileKey,providerKey,setting} from './config';

// Only non-secret, bounded settings are editable. In particular URLs, credentials,
// scope, encryption and deployment switches cannot be changed from the dashboard.
export const EDITABLE = [
 'AI_PROVIDER','AI_MODEL','AI_API_PROTOCOL','AI_BILLING_MODE','AI_JSON_MODE',
 'AI_CHAT_MAX_TOKENS_FIELD','AI_INPUT_USD_PER_MILLION','AI_OUTPUT_USD_PER_MILLION',
 'DEEPSEEK_THINKING','DEEPSEEK_REASONING_EFFORT','AI_DAILY_CALL_LIMIT',
 'AI_DAILY_USD_LIMIT','AI_TOTAL_USD_LIMIT','AI_CALL_USD_LIMIT','AI_MAX_INPUT_BYTES',
 'AI_MAX_INPUT_TOKENS','AI_MAX_OUTPUT_TOKENS','AI_CONVERSATION_TURNS','AI_MEDIA_ENABLED',
] as const;
type Editable = typeof EDITABLE[number];
export type Overrides = Partial<Record<Editable,string>>;
interface RuntimeSettings {revision:number;overrides:Overrides}
const KEY='runtime_config_v1';
const active="('queued','running','retry','waiting_ai','reply_unknown')";
export function safeSettings(env:Env):Overrides {
 const result:Overrides={};
 for(const key of EDITABLE)if(env[key]!==undefined)result[key]=env[key];
 return result;
}
function parseOverrides(value:unknown):Overrides {
 if(!value||typeof value!=='object'||Array.isArray(value))throw new ServiceError('invalid_settings','Expected a settings object');
 const out:Overrides={};
 for(const [key,v] of Object.entries(value)){
  if(!EDITABLE.includes(key as Editable)||typeof v!=='string'||v.length>200||/[\r\n\x00]/.test(v))throw new ServiceError('invalid_settings','Only documented non-secret settings are accepted');
  out[key as Editable]=v;
 }
 return out;
}
export async function runtimeRecord(env:Env) {
 const raw=await setting(env,KEY);
 if(!raw)return {raw:null,revision:0,overrides:{} as Overrides};
 try {
  const row=JSON.parse(raw) as RuntimeSettings;
  if(!Number.isSafeInteger(row.revision)||row.revision<1)throw new Error();
  return {raw,revision:row.revision,overrides:parseOverrides(row.overrides)};
 }catch{throw new ServiceError('invalid_runtime_config','Stored dashboard configuration is invalid; repair the runtime_config_v1 record in D1')}
}
export async function runtimeEnv(env:Env):Promise<Env> {
 if(env.AI_ASYNC_ENABLED!=='true')return env;
 return {...env,...(await runtimeRecord(env)).overrides};
}
export async function configView(deployed:Env) {
 const row=await runtimeRecord(deployed),effective={...deployed,...row.overrides};
 let valid=true,error:string|null=null;
 try{aiConfig(effective)}catch(e){valid=false;error=e instanceof ServiceError?e.message:'Invalid configuration'}
 return {revision:row.revision,source:Object.keys(row.overrides).length?'dashboard':'deployment',overrides:row.overrides,
  effective:safeSettings(effective),deployment:safeSettings(deployed),configuration_valid:valid,configuration_error:error,
  gateway_base_url:deployed.AI_BASE_URL??null,
  providers:[{id:'compatible',label:'CLIProxyAPI / 兼容网关',key_configured:!!deployed.AI_API_KEY},{id:'deepseek',label:'DeepSeek 官方',key_configured:!!deployed.DEEPSEEK_API_KEY},{id:'openai',label:'OpenAI 官方',key_configured:!!deployed.OPENAI_API_KEY}],
  deployment_auto_reply_enabled:deployed.AUTO_REPLY_ENABLED==='true'};
}
export async function saveConfig(deployed:Env,body:Record<string,unknown>) {
 if(!Number.isSafeInteger(body.revision)||Number(body.revision)<0)throw new ServiceError('revision_required','Reload the current settings before saving');
 const old=await runtimeRecord(deployed);
 if(old.revision!==body.revision)throw new ServiceError('configuration_conflict','Settings changed in another session; reload before saving');
 const overrides=parseOverrides(body.overrides),current={...deployed,...old.overrides},next={...deployed,...overrides};
 // Empty overrides explicitly restore deployment defaults, including old OpenAI deployments.
 if(Object.keys(overrides).length&&!['compatible','deepseek'].includes(next.AI_PROVIDER??''))throw new ServiceError('invalid_settings','The dashboard supports compatible and DeepSeek providers');
 const c=aiConfig(next);
 if(!providerKey(next))throw new ServiceError('provider_secret_missing','Add the selected provider API key in Cloudflare Secrets first');
 if(!c.baseUrl.startsWith('https://'))throw new ServiceError('https_required','The configured provider URL must use HTTPS');
 if(!['true','false'].includes(next.AI_MEDIA_ENABLED??'false'))throw new ServiceError('invalid_settings','Media switch must be true or false');
 const reserve=Math.ceil(c.maxInputTokens*c.inputMicrosPerToken+c.maxOutputTokens*c.outputMicrosPerToken);
 if(reserve>c.callMicros||reserve>c.dailyMicros||reserve>c.totalMicros)throw new ServiceError('reservation_exceeds_limit','Worst-case input and output reservation exceeds a configured USD budget; reduce tokens or review the budget');
 let changed=true;
 try{changed=await profileKey(current)!==await profileKey(next)}catch{/* Repairing an invalid profile requires the same explicit confirmation. */}
 if(changed&&body.confirm_profile_change!==true)throw new ServiceError('profile_change_confirmation_required','Changing the backend profile pauses automatic replies and requires real two-turn acceptance');
 const busy=await deployed.DB.prepare(`SELECT COUNT(*) n FROM ai_jobs WHERE status IN ${active}`).first<number>('n');
 if(busy)throw new ServiceError('jobs_in_progress','Wait for in-flight jobs to finish before changing settings');
 const value=JSON.stringify({revision:old.revision+1,overrides});
 const writes=[deployed.DB.prepare(`INSERT INTO ai_settings(key,value) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM ai_jobs WHERE status IN ${active})
  ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE ai_settings.value=?`).bind(KEY,value,old.raw??'')];
 if(changed)writes.push(deployed.DB.prepare("UPDATE ai_settings SET value='false' WHERE key IN ('production_approved','auto_reply_enabled') AND EXISTS(SELECT 1 FROM ai_settings WHERE key=? AND value=?)").bind(KEY,value));
 const results=await deployed.DB.batch(writes);
 if(!results[0].meta.changes)throw new ServiceError('configuration_conflict','Settings or job state changed; reload before saving');
 return {saved:true,profile_changed:changed,requires_acceptance:changed,...await configView(deployed)};
}
