import html from './index.html';
import css from './style.css.txt';
import js from './app.browser.js';
const headers={
 'Cache-Control':'no-store',
 'X-Content-Type-Options':'nosniff',
 'Referrer-Policy':'no-referrer',
 'X-Frame-Options':'DENY',
 'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
 'Permissions-Policy':'camera=(), microphone=(), geolocation=()',
};
// The public login shell contains no private data. Every data/mutation API still
// requires the ADMIN_TOKEN bearer header; the browser keeps it in memory only.
export function dashboardAsset(request:Request):Response|null {
 const path=new URL(request.url).pathname;
 const asset=path==='/admin'||path==='/admin/'?[html,'text/html; charset=utf-8']:
  path==='/admin/ui/style.css'?[css,'text/css; charset=utf-8']:
  path==='/admin/ui/app.js'?[js,'text/javascript; charset=utf-8']:null;
 if(!asset)return null;
 if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405,headers:{...headers,Allow:'GET, HEAD'}});
 return new Response(request.method==='HEAD'?null:asset[0],{headers:{...headers,'Content-Type':asset[1]}});
}
