import {initWasm,Resvg} from '@resvg/resvg-wasm';
import wasm from '@resvg/resvg-wasm/index_bg.wasm';
import font from './assets/DejaVuSans.ttf';
import {Diagram,parsePlan} from './types';
let initialized:Promise<void>|undefined;
const escape=(s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
export function diagramSvg(diagram:Diagram) {
 parsePlan({kind:'diagram',title:'',query:'',prompt:'',diagram});
 const shapes=diagram.elements.map(e=>{
  const dx=e.x2-e.x1,dy=e.y2-e.y1,len=Math.hypot(dx,dy),angle=Math.atan2(dy,dx)*180/Math.PI;
  const line=(x1:number,y1:number,x2:number,y2:number)=>`<path d="M${x1} ${y1}L${x2} ${y2}"/>`;
  const label=e.label?`<text x="${len/2}" y="-16" text-anchor="middle" stroke="none" fill="#172b4d" font-size="18">${escape(e.label)}</text>`:'';
  let content='';
  if(e.type==='text')return `<text x="${e.x1}" y="${e.y1}" stroke="none" fill="#172b4d" font-size="18">${escape(e.label)}</text>`;
  if(e.type==='node')return `<circle cx="${e.x1}" cy="${e.y1}" r="5" fill="#172b4d"/>`;
  if(e.type==='ground')return `<g transform="translate(${e.x1},${e.y1})">${line(0,0,0,12)}${line(-14,12,14,12)}${line(-9,18,9,18)}${line(-4,24,4,24)}</g>`;
  if(e.type==='block')return `<rect x="${Math.min(e.x1,e.x2)}" y="${Math.min(e.y1,e.y2)}" width="${Math.abs(dx)}" height="${Math.abs(dy)}" rx="5" fill="#eff6ff"/><text x="${(e.x1+e.x2)/2}" y="${(e.y1+e.y2)/2+6}" text-anchor="middle" stroke="none" fill="#172b4d" font-size="18">${escape(e.label)}</text>`;
  const lead=Math.max(8,(len-60)/2);
  if(e.type==='wire'||e.type==='arrow')content=line(0,0,len,0)+(e.type==='arrow'?`<path d="M${len-10} -6L${len} 0L${len-10} 6"/>`:'');
  if(e.type==='resistor')content=line(0,0,lead,0)+`<path d="M${lead} 0l5 -10 10 20 10 -20 10 20 10 -20 10 20 5 -10"/>`+line(lead+60,0,len,0);
  if(e.type==='transmission')content=line(0,0,lead,0)+`<rect x="${lead}" y="-7" width="60" height="14" fill="#dbeafe"/>`+line(lead+60,0,len,0);
  if(e.type==='capacitor')content=line(0,0,len/2-5,0)+line(len/2-5,-17,len/2-5,17)+line(len/2+5,-17,len/2+5,17)+line(len/2+5,0,len,0);
  if(e.type==='source')content=line(0,0,len/2-20,0)+`<circle cx="${len/2}" cy="0" r="20"/>`+line(len/2+20,0,len,0)+`<text x="${len/2}" y="7" text-anchor="middle" stroke="none" fill="#172b4d">~</text>`;
  if(e.type==='inductor')content=line(0,0,lead,0)+`<path d="M${lead} 0q0 -18 7.5 -18t7.5 18q0 -18 7.5 -18t7.5 18q0 -18 7.5 -18t7.5 18q0 -18 7.5 -18t7.5 18"/>`+line(lead+60,0,len,0);
  return `<g transform="translate(${e.x1},${e.y1}) rotate(${angle})">${content}${label}</g>`;
 }).join('');
 return `<svg xmlns="http://www.w3.org/2000/svg" width="${diagram.width}" height="${diagram.height}" viewBox="0 0 ${diagram.width} ${diagram.height}"><rect width="100%" height="100%" fill="white"/><g stroke="#172b4d" stroke-width="2.5" fill="none" font-family="DejaVu Sans">${shapes}</g></svg>`;
}
export async function renderDiagram(diagram:Diagram) {
 initialized??=initWasm(wasm);
 await initialized;
 const renderer=new Resvg(diagramSvg(diagram),{font:{fontBuffers:[new Uint8Array(font)],defaultFontFamily:'DejaVu Sans'},background:'white'});
 try {const image=renderer.render();try{return new Uint8Array(image.asPng())}finally{image.free()}}finally{renderer.free()}
}
