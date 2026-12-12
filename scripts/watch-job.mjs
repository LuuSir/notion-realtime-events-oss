#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
const c=JSON.parse(await readFile(new URL('../.secrets/admin.json',import.meta.url),'utf8')),id=process.argv[2];
if(!id)throw new Error('Usage: watch-job.mjs EVENT_ID');
let previous='';
for(let n=0;n<30;n++){
 const res=await fetch(c.url+'/admin/ai/jobs?limit=100',{headers:{Authorization:`Bearer ${c.ADMIN_TOKEN}`},redirect:'error',signal:AbortSignal.timeout(10000)});
 if(!res.ok)throw new Error('Admin status HTTP '+res.status);
 const {jobs}=await res.json(),job=jobs.find(j=>j.event_id===id);
 const state=JSON.stringify(job);
 if(state!==previous){console.log(state??JSON.stringify({missing:true}));previous=state}
 if(job&&!['queued','running','waiting_ai','retry','reply_unknown'].includes(job.status))process.exit(job.status==='done'?0:2);
 await delay(5000);
}
console.log(JSON.stringify({watch_timeout:true,event_id:id}));process.exitCode=3;
