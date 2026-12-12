#!/usr/bin/env node
import {readFile,writeFile} from 'node:fs/promises';
const c=JSON.parse(await readFile(new URL('../.secrets/admin.json',import.meta.url),'utf8'));
const expected=process.argv.includes('--expect-auto-on');
const request=(path,options={})=>fetch(c.url+path,{redirect:'error',signal:AbortSignal.timeout(15000),...options});
const [health,unauthorized,unsigned,status]=await Promise.all([
 request('/health'),request('/admin/ai/jobs'),request('/webhooks/notion',{method:'POST',body:'{}'}),request('/admin/ai/status',{headers:{Authorization:`Bearer ${c.ADMIN_TOKEN}`}}),
]);
if(health.status!==200||unauthorized.status!==401||unsigned.status!==401||status.status!==200)throw new Error('Live trust-boundary check failed');
const ai=await status.json();
if(ai.automatic_replies!==expected||ai.content_encryption_configured!==true||ai.configuration_valid!==true||(expected&&ai.production_approved!==true))throw new Error('Unexpected production mode, configuration or encryption state');
const record={checked_at:new Date().toISOString(),url:c.url,health:await health.json(),admin_without_auth_status:unauthorized.status,unsigned_webhook_status:unsigned.status,automatic_replies:ai.automatic_replies,production_approved:ai.production_approved,provider:ai.provider,provider_key_configured:ai.provider_key_configured,protocol:ai.protocol,billing_mode:ai.limits.billingMode,max_output_tokens:ai.limits.maxOutputTokens,daily_call_limit:ai.limits.dailyCalls,transport_encrypted:ai.transport_encrypted,configuration_valid:ai.configuration_valid,content_encryption_configured:ai.content_encryption_configured,model:ai.model,profile_key:ai.profile_key,job_counts:ai.jobs,budgets:ai.budgets};
await writeFile(new URL('../ai-live-verification.json',import.meta.url),JSON.stringify(record,null,2)+'\n');console.log(JSON.stringify(record,null,2));
