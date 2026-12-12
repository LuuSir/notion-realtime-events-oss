import {Env,ServiceError} from '../types';
import {aiConfig} from './config';
import {tutorInstructions} from './context';
import {AIProvider,AIResult,ProviderError,REPLY_FORMAT,structured,replyFormat} from './contracts';
import {CompatibleProvider} from './compatible';
export {AIProvider,AIResult,ProviderError,REPLY_FORMAT,structured} from './contracts';
export class OpenAIProvider implements AIProvider {
  readonly name='openai';
  constructor(private env:Env){}
  private async request(path:string,method:string,body?:unknown,sensitiveCreate=false):Promise<Record<string,any>> {
    if(!this.env.OPENAI_API_KEY)throw new ProviderError('missing_openai_key','OPENAI_API_KEY Secret is required');
    let response:Response;
    try {response=await fetch('https://api.openai.com/v1/'+path,{method,headers:{Authorization:`Bearer ${this.env.OPENAI_API_KEY}`,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),redirect:'manual',signal:AbortSignal.timeout(15000)})}
    catch {throw new ProviderError('openai_network','OpenAI network outcome is unknown',!sensitiveCreate,sensitiveCreate)}
    if(!response.ok){
      await response.body?.cancel();
      const ambiguous=sensitiveCreate&&(response.status>=500||response.status===408);
      throw new ProviderError(`openai_${response.status}`,`OpenAI API returned HTTP ${response.status}`,!ambiguous&&(response.status===429||response.status>=500),ambiguous,Math.min(300,Number(response.headers.get('Retry-After'))||10));
    }
    try{return await response.json()}catch{throw new ProviderError('openai_invalid_response','OpenAI returned an unreadable response',false,sensitiveCreate)}
  }
  private body(conversation:string,input:string) {return {model:aiConfig(this.env).model,conversation,instructions:tutorInstructions(this.env),input:[{role:'user',content:[{type:'input_text',text:input}]}],text:{format:replyFormat(this.env.AI_MEDIA_ENABLED==='true')},truncation:'disabled'}}
  async createConversation(scope:{pageId:string;discussionId:string}) {
    const result=await this.request('conversations','POST',{metadata:{page_id:scope.pageId,discussion_id:scope.discussionId,application:'notion-study-assistant'}});
    if(typeof result.id!=='string')throw new ProviderError('openai_invalid_conversation','Conversation ID missing');return result.id;
  }
  async countInput(conversation:string,input:string) {
    const body=this.body(conversation,input);
    const result=await this.request('responses/input_tokens','POST',body);
    if(!Number.isSafeInteger(result.input_tokens)||result.input_tokens<0)throw new ProviderError('openai_invalid_count','Official input token counter returned invalid data');
    // Reserve additional room for provider framing changes; never rely on character estimates alone.
    return result.input_tokens+512;
  }
  async start(conversation:string,input:string,eventId:string) {
    const result=await this.request('responses','POST',{...this.body(conversation,input),max_output_tokens:aiConfig(this.env).maxOutputTokens,background:true,store:true,service_tier:'default',metadata:{notion_event_id:eventId}},true);
    return this.parse(result);
  }
  async retrieve(id:string) {return this.parse(await this.request('responses/'+encodeURIComponent(id),'GET'))}
  private parse(result:Record<string,any>):AIResult {
    if(typeof result.id!=='string'||typeof result.status!=='string')throw new ProviderError('openai_invalid_response','Response ID/status missing',false,true);
    const valid=(n:unknown)=>Number.isSafeInteger(n)&&Number(n)>=0?Number(n):undefined;
    const parsed:AIResult={id:result.id,status:result.status,inputTokens:valid(result.usage?.input_tokens),outputTokens:valid(result.usage?.output_tokens)};
    if(result.status==='completed') {
      const output=(result.output??[]).filter((i:any)=>i.type==='message').flatMap((i:any)=>i.content??[]).filter((c:any)=>c.type==='output_text').map((c:any)=>c.text).join('');
      return structured(parsed,output);
    }
    return parsed;
  }
}
/** Future official Codex SDK/VPS bridge. No remote execution is currently attempted. */
export class CodexProvider implements AIProvider {
  readonly name='codex';
  private disabled():never{throw new ProviderError('codex_disabled','CodexProvider is reserved for a future authenticated official Codex SDK bridge')}
  async createConversation(_scope:{pageId:string;discussionId:string}):Promise<string>{return this.disabled()}
  async countInput(_id:string,_input:string):Promise<number>{return this.disabled()}
  async start(_id:string,_input:string,_event:string):Promise<AIResult>{return this.disabled()}
  async retrieve(_id:string):Promise<AIResult>{return this.disabled()}
}
export function provider(env:Env):AIProvider {
  const name=aiConfig(env).provider;
  if(name==='openai')return new OpenAIProvider(env);
  if(name==='compatible'||name==='deepseek')return new CompatibleProvider(env);
  return new CodexProvider();
}
