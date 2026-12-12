#!/usr/bin/env node
import {readFile,writeFile,chmod,unlink} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {dirname,resolve} from 'node:path';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const config=JSON.parse(await readFile(resolve(root,'.secrets/admin.json'),'utf8'));
const [action,eventId]=process.argv.slice(2);
const paths={events:'/admin/events',open:'/admin/bootstrap/open',status:'/admin/bootstrap',close:'/admin/bootstrap/close',retry:`/admin/events/${eventId}/retry`};
async function request(path,method='GET') {
  const response=await fetch(config.url+path,{method,headers:{Authorization:`Bearer ${config.ADMIN_TOKEN}`},redirect:'error'});
  const body=await response.json();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.error??body.status??'request failed'}`);
  return {response,body};
}
if(action==='finalize') {
  const {body}=await request('/admin/bootstrap');
  if(!body.verification_token) throw new Error('Notion has not delivered a verification token yet');
  // Send via stdin, never command arguments or stdout. Temporary token never touches disk.
  const result=spawnSync(resolve(root,'node_modules/.bin/wrangler'),['secret','bulk'],{cwd:root,input:JSON.stringify({NOTION_VERIFICATION_TOKEN:body.verification_token}),encoding:'utf8',stdio:['pipe','pipe','pipe']});
  if(result.status!==0) throw new Error('Wrangler secret upload failed; inspect the CLI auth state (token was not printed)');
  await request('/admin/bootstrap/close','POST');
  if(!process.argv.includes('--keep-verification-file')) {
    await unlink(resolve(root,'.secrets/notion-verification-token.txt')).catch(error=>{if(error.code!=='ENOENT')throw error});
  }
  console.log('Verification Secret installed; encrypted staging token deleted; initialization endpoints closed.');
  if(process.argv.includes('--keep-verification-file'))console.log('The private export file is retained for manual verification; remove it after Notion confirms the subscription.');
} else if(action==='export-verification') {
  // User needs this value for Notion's manual verification form. Do not print it in chat/logs.
  const {body}=await request('/admin/bootstrap');
  if(!body.verification_token) throw new Error('Notion has not delivered a verification token yet');
  const path=resolve(root,'.secrets/notion-verification-token.txt');
  await writeFile(path,body.verification_token,{mode:0o600});await chmod(path,0o600);
  console.log('Saved the token in .secrets/notion-verification-token.txt (0600). Use it only in Notion’s verification form, then remove the file.');
} else if(action==='status') {
  const {body}=await request(paths.status);
  console.log(JSON.stringify({status:body.verification_token?'verification_received':body.status}));
} else if(paths[action]) {
  const {body}=await request(paths[action],['open','close','retry'].includes(action)?'POST':'GET');
  console.log(JSON.stringify(body,null,2));
} else {
  console.log('Usage: node scripts/admin.mjs events|open|status|export-verification|finalize|close|retry <event-id>');
  process.exitCode=1;
}
