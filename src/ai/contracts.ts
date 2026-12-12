import {ServiceError} from '../types';
import {MediaPlan,parsePlan,MEDIA_SCHEMA} from '../media/types';
export interface AIResult {id:string;status:string;answer?:string;summary?:string;inputTokens?:number;outputTokens?:number;invalidReason?:string;outputPreview?:string;media?:MediaPlan|null;mediaWarning?:string}
export interface AIProvider {
 readonly name:string;
 createConversation(scope:{pageId:string;discussionId:string}):Promise<string>;
 countInput(conversationId:string,input:string):Promise<number>;
 start(conversationId:string,input:string,eventId:string):Promise<AIResult>;
 retrieve(responseId:string):Promise<AIResult>;
}
export class ProviderError extends ServiceError {
 constructor(code:string,message:string,retryable=false,public ambiguous=false,retryAfter=10){super(code,message,retryable,retryAfter)}
}
export const validTokens=(n:unknown)=>Number.isSafeInteger(n)&&Number(n)>=0?Number(n):undefined;
export function structured(result:AIResult,text:string):AIResult {
 const invalid=(reason:string)=>({...result,status:'invalid_output',invalidReason:reason+':chars='+text.length,outputPreview:new TextDecoder().decode(new TextEncoder().encode(text).slice(0,16384))});
 const clean=text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i,'$1');
 let body:unknown;try{body=JSON.parse(clean)}catch{return invalid('json_parse')}
 if(!body||typeof body!=='object')return invalid('json_object_required');
 const b=body as Record<string,unknown>;
 if(typeof b.answer!=='string'||!b.answer.trim())return invalid('answer_missing');
 if(b.answer.length>8000)return invalid('answer_too_long');
 if(typeof b.summary!=='string'||!b.summary.trim())return invalid('summary_missing');
 if(b.summary.length>2400)return invalid('summary_too_long');
 let media:MediaPlan|null=null,mediaWarning:string|undefined;
 try{media=parsePlan(b.media)}catch{mediaWarning='media_invalid_plan'}
 return {...result,answer:b.answer,summary:b.summary,media,mediaWarning};
}

export const REPLY_FORMAT={type:'json_schema',name:'learning_reply',strict:true,schema:{type:'object',additionalProperties:false,properties:{answer:{type:'string'},summary:{type:'string'}},required:['answer','summary']}};
export function replyFormat(enabled:boolean){return enabled?{...REPLY_FORMAT,schema:{...REPLY_FORMAT.schema,properties:{...REPLY_FORMAT.schema.properties,media:MEDIA_SCHEMA},required:['answer','summary','media']}}:REPLY_FORMAT}
