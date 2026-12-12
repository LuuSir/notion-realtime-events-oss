import {DurableObject} from 'cloudflare:workers';
import {Env} from './types';
import {ACTIVE,processPageOnce} from './ai/jobs';
import {runtimeEnv} from './ai/runtime';
/** One SQLite-backed durable alarm coordinator per workspace/page. */
export class PageQueue extends DurableObject<Env> {
  async fetch(request:Request):Promise<Response> {
    if(request.method!=='POST')return new Response('Method not allowed',{status:405});
    const {page_key}=await request.json<{page_key?:string}>();
    if(!page_key||!/^[a-f0-9]{32}:[a-f0-9]{32}$/.test(page_key))return new Response('Invalid page key',{status:400});
    await this.ctx.blockConcurrencyWhile(async()=>{
      const saved=await this.ctx.storage.get<string>('page_key');
      if(saved&&saved!==page_key)throw new Error('Page identity mismatch');
      await this.ctx.storage.put('page_key',page_key);
      const current=await this.ctx.storage.getAlarm();
      if(current===null||current>Date.now()+1000)await this.ctx.storage.setAlarm(Date.now()+100);
    });
    return new Response('Scheduled',{status:202});
  }
  async alarm():Promise<void> {
    const key=await this.ctx.storage.get<string>('page_key');if(!key)return;
    // Watchdog survives process termination; processing stages are already durable in D1.
    await this.ctx.storage.setAlarm(Date.now()+181000);
    await processPageOnce(await runtimeEnv(this.env),key);
    // Short final critical section prevents a simultaneous wake from being lost.
    await this.ctx.blockConcurrencyWhile(async()=>{
      const next=await this.env.DB.prepare(`SELECT available_at FROM ai_jobs WHERE page_key=? AND status IN ${ACTIVE} ORDER BY created_at,event_id LIMIT 1`).bind(key).first<number>('available_at');
      const lease=await this.env.DB.prepare('SELECT lease_until FROM ai_page_locks WHERE page_key=?').bind(key).first<number>('lease_until');
      if(next!==null)await this.ctx.storage.setAlarm(Math.max(Date.now()+100,next,(lease??0)+1));
      else await this.ctx.storage.deleteAlarm();
    });
  }
}
