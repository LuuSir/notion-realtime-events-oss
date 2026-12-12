import {MediaError,MediaPlan} from './types';
import {jsonResponse,publicFetch,readImage} from './network';
const text=(s:unknown)=>typeof s==='string'?s.replace(/<[^>]*>/g,' ').replace(/&(?:[a-z]+|#\d+);/gi,' ').replace(/\s+/g,' ').trim().slice(0,240):'';
/** Public, attributed Commons images; no credentials or notebook text in the query. */
export async function searchImage(plan:MediaPlan) {
 const url=new URL('https://commons.wikimedia.org/w/api.php');
 for(const [k,v] of Object.entries({action:'query',generator:'search',gsrsearch:plan.query,gsrnamespace:'6',gsrlimit:'5',prop:'imageinfo',iiprop:'url|extmetadata',iiurlwidth:'1200',format:'json'}))url.searchParams.set(k,v);
 const result=await jsonResponse(await publicFetch(url.href,['commons.wikimedia.org']));
 const pages=Object.values(result.query?.pages??{}) as any[];
 for(const page of pages.sort((a,b)=>(a.index??0)-(b.index??0))){
  const info=page.imageinfo?.[0],meta=info?.extmetadata;
  if(!info||!meta?.LicenseShortName?.value||!meta?.Artist?.value||!info.descriptionurl)continue;
  const source=new URL(info.descriptionurl);if(source.hostname!=='commons.wikimedia.org'||source.protocol!=='https:')continue;
  const license=text(meta.LicenseShortName.value);
  if(!/^(CC BY(?:-SA)?|CC0|Public domain)/i.test(license))continue;
  const cc=license.match(/^CC BY(-SA)? (\d\.\d)$/i);
  const licenseUrl=cc?`https://creativecommons.org/licenses/by${cc[1]?'-sa':''}/${cc[2]}/`:license.startsWith('CC0')?'https://creativecommons.org/publicdomain/zero/1.0/':'https://commons.wikimedia.org/wiki/Commons:Public_domain';
  try{
   const image=await readImage(await publicFetch(info.thumburl??info.url,['upload.wikimedia.org']));
   return {...image,credit:`资料配图（缩放）：${text(page.title)}；作者：${text(meta.Artist.value)}；许可：${license}（${licenseUrl}）；来源：${source.href}`};
  }catch{/* Try another licensed result. Never follow source redirects. */}
 }
 throw new MediaError('media_search_empty','No downloadable, attributed Commons image matched the query');
}
