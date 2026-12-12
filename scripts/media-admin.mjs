#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
const config=JSON.parse(await readFile(new URL('../.secrets/admin.json',import.meta.url),'utf8'));
const [eventId,planFile,...flags]=process.argv.slice(2);
if(!eventId||!planFile)throw new Error('Usage: media-admin.mjs EVENT_ID PLAN_JSON [--allow-reply]');
const media=JSON.parse(await readFile(planFile,'utf8')),post=flags.includes('--allow-reply');
let previous='';
for(let n=0;n<20;n++){
 const response=await fetch(config.url+'/admin/ai/media/test',{method:'POST',headers:{Authorization:`Bearer ${config.ADMIN_TOKEN}`,'Content-Type':'application/json'},body:JSON.stringify({event_id:eventId,media,post_reply:post,allow_reply:post}),redirect:'error',signal:AbortSignal.timeout(115000)});
 const result=await response.json(),state=JSON.stringify(result);
 if(state!==previous){console.log(state);previous=state}
 if(!response.ok)process.exit(1);
 if(result.status==='done'||(!post&&result.status==='uploaded'))process.exit(0);
 if(['failed','needs_review','reply_sending'].includes(result.status))process.exit(2);
 await delay(2500);
}
throw new Error('Bounded media test polling window exhausted');
