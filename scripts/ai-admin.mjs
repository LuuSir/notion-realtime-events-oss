#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
const config=JSON.parse(await readFile(new URL('../.secrets/admin.json',import.meta.url),'utf8'));
const [action,id,flag]=process.argv.slice(2);
const paths={regenerate:`/admin/ai/jobs/${id}/regenerate`,diagnostics:`/admin/ai/diagnostics/${id}`,reply:`/admin/ai/replies/${id}`,models:'/admin/ai/models'+(id?'?provider='+encodeURIComponent(id):''),status:'/admin/ai/status',jobs:'/admin/ai/jobs',events:'/admin/events',test:'/admin/ai/test',retry:`/admin/ai/jobs/${id}/retry`,approve:'/admin/ai/approve',off:'/admin/ai/mode',on:'/admin/ai/mode'};
if(!paths[action])throw new Error('Usage: ai-admin.mjs status|regenerate EVENT_ID --allow-regeneration|diagnostics EVENT_ID|reply EVENT_ID|models [compatible|deepseek]|jobs|events|test EVENT_ID --allow-reply|retry EVENT_ID|approve --confirmed|off|on');
let body;
if(action==='test'){if(flag!=='--allow-reply')throw new Error('An explicit --allow-reply is required');body={event_id:id,allow_reply:true}}
if(action==='retry')body={};
if(action==='regenerate'){if(flag!=='--allow-regeneration')throw new Error('An explicit --allow-regeneration is required');body={allow_regeneration:true}}
if(action==='approve'){if(id!=='--confirmed')throw new Error('Review the two real replies, then use --confirmed');body={confirmed:true}}
if(action==='on'||action==='off')body={enabled:action==='on'};
const res=await fetch(config.url+paths[action],{method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,redirect:'error',headers:{Authorization:`Bearer ${config.ADMIN_TOKEN}`,'Content-Type':'application/json'}});
const result=await res.json();console.log(JSON.stringify(result,null,2));if(!res.ok)process.exitCode=1;
