import {Env} from '../types';
import {readBody} from '../security';
import {aiConfig,assertProviderReady,providerKey} from './config';
import {AIProvider,AIResult,ProviderError,structured,validTokens,REPLY_FORMAT,replyFormat} from './contracts';
import {tutorInstructions} from './context';
/** Stateless protocols: D1 owns bounded, discussion-scoped summaries and context. */
export class CompatibleProvider implements AIProvider {
 readonly name:string;
 constructor(private env:Env){this.name=aiConfig(env).provider}
 async createConversation(_scope:{pageId:string;discussionId:string}){return 'local_'+crypto.randomUUID()}
 async countInput(_conversation:string,input:string){
  const c=aiConfig(this.env);
  // No compatible token-count endpoint is assumed. Bound bytes and reserve the entire input allowance.
  if(new TextEncoder().encode(input).byteLength>c.maxBytes||new TextEncoder().encode(tutorInstructions(this.env)+input).byteLength+2048>c.maxInputTokens)throw new ProviderError('input_budget_exceeded','Compatible context exceeds the conservative byte/framing bound');
  return c.maxInputTokens;
 }
 private async request(path:string,body?:unknown):Promise<Record<string,any>> {
  assertProviderReady(this.env);const c=aiConfig(this.env),generation=body!==undefined;
  const headers:Record<string,string>={'Content-Type':'application/json'};
  if(c.protocol==='anthropic_messages'){headers['x-api-key']=providerKey(this.env)!;headers['anthropic-version']='2023-06-01'}
  else headers.Authorization=`Bearer ${providerKey(this.env)}`;
  let res:Response;
  try{res=await fetch(c.baseUrl+'/'+path,{method:generation?'POST':'GET',headers,body:generation?JSON.stringify(body):undefined,redirect:'manual',signal:AbortSignal.timeout(c.timeoutSeconds*1000)})}
  catch{throw new ProviderError('ai_network','AI request timed out or lost its response',!generation,generation)}
  if(!res.ok){await res.body?.cancel();const ambiguous=generation&&(res.status>=500||res.status===408);throw new ProviderError('ai_'+res.status,`AI API returned HTTP ${res.status}`,!ambiguous&&(res.status===429||res.status>=500),ambiguous,Math.min(300,Number(res.headers.get('Retry-After'))||10))}
  try{
   const raw=await readBody(new Request('https://parser.internal',{method:'POST',body:res.body}),262144);
   const parsed=JSON.parse(new TextDecoder().decode(raw));if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error();return parsed;
  }catch{throw new ProviderError('ai_invalid_response','AI API returned invalid or oversized JSON',false,generation)}
 }
 async models():Promise<string[]> {
  const body=await this.request('models');
  if(!Array.isArray(body.data))throw new ProviderError('ai_invalid_models','Model list did not include a data array');
  return body.data.map((v:any)=>v?.id).filter((id:unknown):id is string=>typeof id==='string'&&id.length<=200).slice(0,200);
 }
 async start(_conversation:string,input:string,_eventId:string):Promise<AIResult>{
  const c=aiConfig(this.env),instructions=tutorInstructions(this.env),format=replyFormat(this.env.AI_MEDIA_ENABLED==='true');let result:Record<string,any>;
  if(c.protocol==='chat_completions'){
   result=await this.request('chat/completions',{model:c.model,messages:[{role:'system',content:instructions},{role:'user',content:input}],[c.maxTokensField]:c.maxOutputTokens,stream:false,...(c.provider==='deepseek'?{thinking:{type:c.deepseekThinking},...(c.deepseekThinking==='enabled'?{reasoning_effort:c.deepseekReasoningEffort}:{})}:{}),...(c.jsonMode==='json_object'?{response_format:{type:'json_object'}}:c.jsonMode==='json_schema'?{response_format:{type:'json_schema',json_schema:{name:format.name,strict:true,schema:format.schema}}}:{})});
   const choice=result.choices?.[0],id=result.id;
   if(typeof id!=='string'||!choice)throw new ProviderError('ai_invalid_response','Chat response did not include a response ID and choice',false,true);
   const usage={inputTokens:validTokens(result.usage?.prompt_tokens),outputTokens:validTokens(result.usage?.completion_tokens)};
   return choice.finish_reason!=='stop'?{id,status:'incomplete',...usage}:structured({id,status:'completed',...usage},typeof choice.message?.content==='string'?choice.message.content:'');
  }
  if(c.protocol==='responses'){
   result=await this.request('responses',{model:c.model,instructions,input:[{role:'user',content:[{type:'input_text',text:input}]}],max_output_tokens:c.maxOutputTokens,stream:false,store:false,...(c.jsonMode!=='prompt'?{text:{format:c.jsonMode==='json_schema'?format:{type:'json_object'}}}:{})});
   if(typeof result.id!=='string')throw new ProviderError('ai_invalid_response','Responses API did not return a response ID',false,true);
   const usage={inputTokens:validTokens(result.usage?.input_tokens),outputTokens:validTokens(result.usage?.output_tokens)};
   // A proxy may omit status for a synchronous response; require a message output in that case.
   if(result.status&&result.status!=='completed')return {id:result.id,status:['queued','in_progress'].includes(result.status)?'unsupported_async':result.status,...usage};
   const output=Array.isArray(result.output)?result.output:[];
   const text=output.filter((i:any)=>i?.type==='message').flatMap((i:any)=>Array.isArray(i.content)?i.content:[]).filter((p:any)=>p?.type==='output_text'&&typeof p.text==='string').map((p:any)=>p.text).join('');
   return structured({id:result.id,status:'completed',...usage},text);
  }
  result=await this.request('messages',{model:c.model,system:instructions,messages:[{role:'user',content:input}],max_tokens:c.maxOutputTokens,stream:false});
  if(typeof result.id!=='string')throw new ProviderError('ai_invalid_response','Messages API did not return a response ID',false,true);
  const u=result.usage;const inputCount=validTokens(u?.input_tokens),outputCount=validTokens(u?.output_tokens);
  const cached=[u?.cache_read_input_tokens,u?.cache_creation_input_tokens];
  const inputTokens=inputCount===undefined||cached.some(n=>n!==undefined&&validTokens(n)===undefined)?undefined:inputCount+cached.reduce((n:number,v:unknown)=>n+(validTokens(v)??0),0);
  const usage={inputTokens,outputTokens:outputCount};
  if(result.stop_reason!=='end_turn')return {id:result.id,status:'incomplete',...usage};
  const text=(Array.isArray(result.content)?result.content:[]).filter((p:any)=>p?.type==='text'&&typeof p.text==='string').map((p:any)=>p.text).join('');
  return structured({id:result.id,status:'completed',...usage},text);
 }
 async retrieve(_id:string):Promise<AIResult>{throw new ProviderError('ai_retrieve_needs_review','This synchronous API cannot recover a completed response after interruption; inspect it before retrying')}
}
