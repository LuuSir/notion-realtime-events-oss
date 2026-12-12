import {readBody} from '../security';
import {MAX_IMAGE_BYTES,MediaError} from './types';
export async function jsonResponse(res:Response,max=256*1024):Promise<any> {
 if(!res.ok){await res.body?.cancel();throw new MediaError('media_http_'+res.status,`Media API returned HTTP ${res.status}`,res.status===429||res.status>=500,15)}
 try{return JSON.parse(new TextDecoder().decode(await readBody(new Request('https://media-parser.invalid',{method:'POST',body:res.body}),max)))}catch{throw new MediaError('media_invalid_response','Unreadable or oversized media response')}
}
export async function publicFetch(url:string,hosts:string[]) {
 const u=new URL(url);
 if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||!hosts.includes(u.hostname))throw new MediaError('media_unsafe_url','Image source is not an approved HTTPS host');
 return fetch(u.href,{redirect:'manual',signal:AbortSignal.timeout(15000),headers:{'User-Agent':'NotionStudyAssistant/1.0 (educational image lookup)'}});
}
export function imageMime(data:Uint8Array) {
 if(data.length<16||data.length>MAX_IMAGE_BYTES)throw new MediaError('media_image_size','Image is empty or exceeds 4 MiB');
 if(data[0]===137&&data[1]===80&&data[2]===78&&data[3]===71&&data[4]===13&&data[5]===10&&data[6]===26&&data[7]===10){
  const v=new DataView(data.buffer,data.byteOffset,data.byteLength);
  if(data.length<24||v.getUint32(16)>4096||v.getUint32(20)>4096||!v.getUint32(16)||!v.getUint32(20))throw new MediaError('media_image_dimensions','PNG dimensions exceed limits');
  return 'image/png';
 }
 if(data[0]===255&&data[1]===216&&data[2]===255)return 'image/jpeg';
 if(new TextDecoder().decode(data.slice(0,4))==='RIFF'&&new TextDecoder().decode(data.slice(8,12))==='WEBP')return 'image/webp';
 throw new MediaError('media_image_type','Only PNG, JPEG and WebP raster attachments are accepted');
}
export async function readImage(res:Response) {
 if(!res.ok){await res.body?.cancel();throw new MediaError('media_download_'+res.status,'Image download failed')}
 const data=await readBody(new Request('https://image-parser.invalid',{method:'POST',body:res.body}),MAX_IMAGE_BYTES);
 return {data,mime:imageMime(data)};
}
