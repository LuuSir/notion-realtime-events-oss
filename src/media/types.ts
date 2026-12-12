import {ServiceError} from '../types';
export const ELEMENTS=['wire','arrow','resistor','capacitor','inductor','source','transmission','block','text','node','ground'] as const;
export interface DiagramElement {type:typeof ELEMENTS[number];x1:number;y1:number;x2:number;y2:number;label:string}
export interface Diagram {width:number;height:number;elements:DiagramElement[]}
export interface MediaPlan {kind:'diagram'|'search'|'generate';title:string;query:string;prompt:string;diagram:Diagram|null}
export class MediaError extends ServiceError {}
export const MAX_IMAGE_BYTES=4*1024*1024;
export function parsePlan(value:unknown):MediaPlan|null {
 if(value===null||value===undefined)return null;
 const bad=()=>{throw new MediaError('media_invalid_plan','Invalid bounded media specification')};
 if(!value||typeof value!=='object'||Array.isArray(value))return bad();
 const p=value as MediaPlan;
 if(!['diagram','search','generate'].includes(p.kind)||typeof p.title!=='string'||p.title.length>120||typeof p.query!=='string'||p.query.length>180||typeof p.prompt!=='string'||p.prompt.length>1500)return bad();
 if(p.kind==='search'&&!p.query.trim()||p.kind==='generate'&&!p.prompt.trim())return bad();
 if(p.kind==='diagram'){
  const d=p.diagram;
  if(!d||!Number.isInteger(d.width)||!Number.isInteger(d.height)||d.width<320||d.width>1400||d.height<240||d.height>1000||!Array.isArray(d.elements)||!d.elements.length||d.elements.length>80)return bad();
  for(const e of d.elements){
   if(!e||!ELEMENTS.includes(e.type)||typeof e.label!=='string'||e.label.length>100||!/^[\x20-\x7e\u0370-\u03ff]*$/.test(e.label))return bad();
   for(const [n,max] of [[e.x1,d.width],[e.x2,d.width],[e.y1,d.height],[e.y2,d.height]])if(!Number.isFinite(n)||n<16||n>max-16)return bad();
   if(!['text','node','ground'].includes(e.type)&&Math.hypot(e.x2-e.x1,e.y2-e.y1)<16)return bad();
   if(['resistor','capacitor','inductor','source','transmission'].includes(e.type)&&Math.hypot(e.x2-e.x1,e.y2-e.y1)<80)return bad();
  }
 }
 return {kind:p.kind,title:p.title,query:p.query,prompt:p.prompt,diagram:p.kind==='diagram'?p.diagram:null};
}
const element={type:'object',additionalProperties:false,properties:{type:{type:'string',enum:ELEMENTS},x1:{type:'number'},y1:{type:'number'},x2:{type:'number'},y2:{type:'number'},label:{type:'string'}},required:['type','x1','y1','x2','y2','label']};
export const MEDIA_SCHEMA={anyOf:[{type:'null'},{type:'object',additionalProperties:false,properties:{kind:{type:'string',enum:['diagram','search','generate']},title:{type:'string'},query:{type:'string'},prompt:{type:'string'},diagram:{anyOf:[{type:'null'},{type:'object',additionalProperties:false,properties:{width:{type:'integer'},height:{type:'integer'},elements:{type:'array',items:element}},required:['width','height','elements']}]}},required:['kind','title','query','prompt','diagram']}]};
