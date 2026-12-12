import {Env,ServiceError} from '../types';
import {digest} from '../security';
export function integer(value:string|undefined,fallback:number,min:number,max:number) {
 const n=value===undefined?fallback:Number(value);
 if(!Number.isSafeInteger(n)||n<min||n>max)throw new ServiceError('invalid_ai_config','AI integer limit is invalid');return n;
}
function usd(value:string|undefined,fallback:number) {
 const n=value===undefined?fallback:Number(value);
 if(!Number.isFinite(n)||n<=0||n>100)throw new ServiceError('invalid_ai_config','AI USD budget is invalid');return Math.floor(n*1_000_000);
}
function rate(value:string|undefined,fallback?:number) {
 const n=value===undefined?fallback:Number(value);
 if(n===undefined||!Number.isFinite(n)||n<=0||n>1000)throw new ServiceError('missing_ai_price_ceiling','Set positive reviewed AI_INPUT_USD_PER_MILLION and AI_OUTPUT_USD_PER_MILLION price ceilings');return n;
}
export function aiConfig(env:Env) {
 const provider=env.AI_PROVIDER??'openai';
 if(!['openai','compatible','deepseek','codex'].includes(provider))throw new ServiceError('invalid_ai_config','Unknown AI provider');
 const model=env.AI_MODEL??(provider==='deepseek'?'deepseek-flash':'gpt-4.1-mini-2025-04-14');
 if(!model||model.length>200||/[\r\n]/.test(model))throw new ServiceError('invalid_ai_config','Invalid model ID');
 if(provider==='openai'&&!['gpt-4.1-mini-2025-04-14','gpt-4.1-mini'].includes(model))throw new ServiceError('unpriced_model','This official OpenAI model has no reviewed price ceiling');
 const local=provider==='compatible'||provider==='deepseek';
 const billingMode=env.AI_BILLING_MODE??'metered';
 if(!['metered','subscription'].includes(billingMode)||(billingMode==='subscription'&&provider!=='compatible'))throw new ServiceError('invalid_ai_config','Subscription billing is only supported for an explicitly configured compatible gateway');
 const protocol=provider==='deepseek'?'chat_completions':provider==='openai'?'responses':env.AI_API_PROTOCOL??'chat_completions';
 if(!['chat_completions','responses','anthropic_messages'].includes(protocol))throw new ServiceError('invalid_ai_config','Unknown AI protocol');
 let url:URL;try{url=new URL(provider==='openai'?'https://api.openai.com/v1':provider==='deepseek'?'https://api.deepseek.com/v1':env.AI_BASE_URL??'')}catch{throw new ServiceError('invalid_ai_config','Set an absolute AI_BASE_URL including its API prefix')}
 if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new ServiceError('invalid_ai_config','API URL must be HTTP(S) without credentials, query or fragment');
 const baseUrl=url.href.replace(/\/+$/,'');
 const maxTokensField=provider==='deepseek'?'max_tokens':env.AI_CHAT_MAX_TOKENS_FIELD??'max_completion_tokens';
 if(!['max_tokens','max_completion_tokens'].includes(maxTokensField))throw new ServiceError('invalid_ai_config','Invalid Chat Completions token-limit field');
 const jsonMode=env.AI_JSON_MODE??'json_object';
 if(!['json_schema','json_object','prompt'].includes(jsonMode))throw new ServiceError('invalid_ai_config','AI_JSON_MODE must be json_schema, json_object or prompt');
 const deepseekThinking=provider==='deepseek'?env.DEEPSEEK_THINKING??'enabled':undefined;
 const deepseekReasoningEffort=provider==='deepseek'?env.DEEPSEEK_REASONING_EFFORT??'high':undefined;
 if(provider==='deepseek'&&(!['enabled','disabled'].includes(deepseekThinking!)||!['low','high','max'].includes(deepseekReasoningEffort!)))throw new ServiceError('invalid_ai_config','Invalid DeepSeek thinking mode or reasoning effort');
 return {provider,model,protocol,baseUrl,jsonMode,maxTokensField,billingMode,localContext:local,
  deepseekThinking,deepseekReasoningEffort,
  timeoutSeconds:integer(env.AI_REQUEST_TIMEOUT_SECONDS,90,15,90),
  maxBytes:integer(env.AI_MAX_INPUT_BYTES,12000,2000,24000),maxInputTokens:integer(env.AI_MAX_INPUT_TOKENS,24000,4000,32000),
  maxOutputTokens:integer(env.AI_MAX_OUTPUT_TOKENS,1500,256,16000),turns:integer(env.AI_CONVERSATION_TURNS,4,1,8),
  dailyCalls:integer(env.AI_DAILY_CALL_LIMIT,20,1,100),dailyMicros:usd(env.AI_DAILY_USD_LIMIT,0.50),totalMicros:usd(env.AI_TOTAL_USD_LIMIT,5),callMicros:usd(env.AI_CALL_USD_LIMIT,0.03),
  // $/million tokens equals microUSD/token. Compatible services require explicit ceilings.
  inputMicrosPerToken:billingMode==='subscription'?0:rate(env.AI_INPUT_USD_PER_MILLION,local?undefined:1),outputMicrosPerToken:billingMode==='subscription'?0:rate(env.AI_OUTPUT_USD_PER_MILLION,local?undefined:4)};
}
export function providerKey(env:Env) {return (env.AI_PROVIDER??'openai')==='openai'?env.OPENAI_API_KEY:env.AI_PROVIDER==='deepseek'?env.DEEPSEEK_API_KEY:env.AI_PROVIDER==='compatible'?env.AI_API_KEY:undefined}
export function assertProviderReady(env:Env) {
 const c=aiConfig(env);
 if(c.provider==='codex')throw new ServiceError('codex_disabled','CodexProvider is not enabled');
 if(!providerKey(env))throw new ServiceError(c.provider==='openai'?'missing_openai_key':c.provider==='deepseek'?'missing_deepseek_key':'missing_ai_key',c.provider==='openai'?'OPENAI_API_KEY Secret is required':c.provider==='deepseek'?'DEEPSEEK_API_KEY Secret is required':'AI_API_KEY Secret is required');
}
export async function profileKey(env:Env) {
 const c=aiConfig(env);
 return digest(JSON.stringify({v:1,provider:c.provider,model:c.model,protocol:c.protocol,base:c.baseUrl,json:c.jsonMode,maxTokensField:c.maxTokensField,billing:c.billingMode,input:c.inputMicrosPerToken,output:c.outputMicrosPerToken,maxBytes:c.maxBytes,maxInput:c.maxInputTokens,maxOutput:c.maxOutputTokens,...(c.provider==='deepseek'?{thinking:c.deepseekThinking,reasoningEffort:c.deepseekThinking==='enabled'?c.deepseekReasoningEffort:undefined}:{})}));
}
export function costMicros(input:number,output:number,env:Env) {const c=aiConfig(env);return Math.ceil(input*c.inputMicrosPerToken+output*c.outputMicrosPerToken)}
export const dayBucket=(now=Date.now())=>'day:'+new Date(now+8*3600_000).toISOString().slice(0,10);
export async function setting(env:Env,key:string) {return env.DB.prepare('SELECT value FROM ai_settings WHERE key=?').bind(key).first<string>('value')}
export async function productionEnabled(env:Env) {
 if(env.AUTO_REPLY_ENABLED!=='true')return false;
 if(await setting(env,'auto_reply_enabled')!=='true'||await setting(env,'production_approved')!=='true'||await setting(env,'budget_frozen')==='true')return false;
 const c=aiConfig(env);
 return await setting(env,'approved_provider')===c.provider&&await setting(env,'approved_model')===c.model&&await setting(env,'approved_profile')===await profileKey(env);
}
