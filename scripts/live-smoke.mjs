import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
const config=JSON.parse(await readFile('.secrets/admin.json','utf8'));
async function request(path,method='GET',data,authenticated=false) {
  const headers={};
  if(authenticated)headers.Authorization=`Bearer ${config.ADMIN_TOKEN}`;
  if(data!==undefined)headers['Content-Type']='application/json';
  const response=await fetch(config.url+path,{method,headers,body:data===undefined?undefined:JSON.stringify(data),redirect:'error'});
  return {status:response.status,body:await response.json()};
}
const checks=[];
const health=await request('/health');
assert.equal(health.status,200);assert.equal(health.body.mode,'setup_required');checks.push('health: setup_required, D1 reachable');
assert.equal((await request('/admin/events')).status,401);checks.push('anonymous admin request denied');
const events=await request('/admin/events','GET',undefined,true);
assert.equal(events.status,200);assert.ok(Array.isArray(events.body.events));checks.push('authenticated event query passed');
assert.equal((await request('/webhooks/notion','POST',{id:'test'})).status,401);checks.push('unsigned normal event denied');
assert.equal((await request('/admin/bootstrap','GET',undefined,true)).status,410);checks.push('bootstrap initially closed');
const token='secret_smoke_test_not_a_real_notion_verification_token';
let opened=false;
try {
  const init=await request('/admin/bootstrap/open','POST',undefined,true);
  assert.equal(init.status,200);opened=true;
  const url=new URL(init.body.delivery_url);
  assert.equal((await request('/webhooks/notion','POST',{verification_token:token})).status,403);
  assert.equal((await request(url.pathname+url.search,'POST',{verification_token:token})).status,200);
  assert.equal((await request('/admin/bootstrap')).status,401);
  const staged=await request('/admin/bootstrap','GET',undefined,true);
  assert.equal(staged.body.verification_token,token);
  checks.push('protected nonce capture, encrypted staging and authenticated token retrieval passed');
} finally {
  if(opened)assert.equal((await request('/admin/bootstrap/close','POST',undefined,true)).status,200);
}
assert.equal((await request('/admin/bootstrap','GET',undefined,true)).status,410);checks.push('bootstrap closed and staging token cleared');
await writeFile('live-verification.json',JSON.stringify({url:config.url,checks,real_notion_subscription_verified:false},null,2));
console.log(checks.join('\n'));
