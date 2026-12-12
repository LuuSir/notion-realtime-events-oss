import {Env} from '../types';
import {aiConfig} from '../ai/config';
import {MediaError,MediaPlan} from './types';
import {imageMime,jsonResponse} from './network';
export function imageConfig(env:Env) {
 const c=aiConfig(env);
 const raw=env.AI_IMAGE_BASE_URL??(env.AI_IMAGE_SUBSCRIPTION_BASE_URL||(c.provider==='compatible'?c.baseUrl:'https://api.openai.com/v1'));
 let u:URL;try{u=new URL(raw)}catch{throw new MediaError('media_image_config','Invalid image API URL')}
 if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash)throw new MediaError('media_image_config','Image API requires HTTPS without URL credentials or query');
 const base=u.href.replace(/\/+$/,'');
 const pinnedSubscription=!!env.AI_IMAGE_SUBSCRIPTION_BASE_URL&&base===env.AI_IMAGE_SUBSCRIPTION_BASE_URL.replace(/\/+$/,'');
 const key=env.AI_IMAGE_API_KEY??((pinnedSubscription||(base===c.baseUrl&&c.provider==='compatible'))?env.AI_API_KEY:undefined);
 if(!key)throw new MediaError('missing_image_key','Set AI_IMAGE_API_KEY for a separate image endpoint');
 const subscription=env.AI_IMAGE_BILLING_MODE==='subscription'&&(pinnedSubscription||(c.provider==='compatible'&&c.billingMode==='subscription'&&base===c.baseUrl));
 const amount=subscription?0:Number(env.AI_IMAGE_USD_PER_CALL);
 if(!subscription&&(!Number.isFinite(amount)||amount<=0||amount>c.callMicros/1e6))throw new MediaError('missing_image_price','Set a reviewed AI_IMAGE_USD_PER_CALL ceiling within the existing per-call budget');
 return {base:u.href.replace(/\/+$/,''),key,model:env.AI_IMAGE_MODEL??'gpt-image-2',micros:Math.ceil(amount*1e6)};
}
export async function generateImage(env:Env,plan:MediaPlan) {
 const c=imageConfig(env);
 let res:Response;
 try{res=await fetch(c.base+'/images/generations',{method:'POST',headers:{Authorization:`Bearer ${c.key}`,'Content-Type':'application/json'},body:JSON.stringify({model:c.model,prompt:plan.prompt,n:1,size:'1024x1024',quality:'low',output_format:'png'}),redirect:'manual',signal:AbortSignal.timeout(90000)})}
 catch{throw new MediaError('media_generation_unknown','Image generation outcome is unknown; do not automatically resend')}
 if(res.status>=500||res.status===408){await res.body?.cancel();throw new MediaError('media_generation_unknown','Image generation outcome is unknown; do not automatically resend')}
 const body=await jsonResponse(res,8*1024*1024),b64=body.data?.[0]?.b64_json;
 if(typeof b64!=='string'||b64.length>6*1024*1024)throw new MediaError('media_image_payload','Image API must return bounded base64 image data; arbitrary remote URLs are not fetched');
 let data:Uint8Array;try{data=Uint8Array.from(atob(b64),c=>c.charCodeAt(0))}catch{throw new MediaError('media_image_payload','Invalid base64 image data')}
 return {data,mime:imageMime(data),credit:'概念示意图（AI 生成，非工程设计图）。'};
}
