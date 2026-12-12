import {Env,ServiceError} from '../types';
import {aiConfig,costMicros,dayBucket,setting} from './config';
export async function reserve(env:Env,eventId:string,inputTokens:number) {
  const c=aiConfig(env);const amount=costMicros(inputTokens,c.maxOutputTokens,env);
  if(!Number.isSafeInteger(inputTokens)||inputTokens<0||inputTokens>c.maxInputTokens||amount>c.callMicros)throw new ServiceError('input_budget_exceeded','Input or per-call cost ceiling exceeded');
  if(await setting(env,'budget_frozen')==='true')throw new ServiceError('budget_frozen','AI generation is frozen after an accounting discrepancy');
  const id=crypto.randomUUID();const day=dayBucket();
  const r=await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO ai_budget(bucket) VALUES(?)').bind(day),
    env.DB.prepare("INSERT OR IGNORE INTO ai_budget(bucket) VALUES('total')"),
    env.DB.prepare(`INSERT INTO ai_reservations(id,event_id,day_bucket,reserved_micros,created_at,input_rate,output_rate)
      SELECT ?,?,?,?,?,?,? WHERE
      (SELECT calls FROM ai_budget WHERE bucket=?)<? AND
      (SELECT spent_micros+reserved_micros FROM ai_budget WHERE bucket=?)+?<=? AND
      (SELECT spent_micros+reserved_micros FROM ai_budget WHERE bucket='total')+?<=?`)
      .bind(id,eventId,day,amount,Date.now(),c.inputMicrosPerToken,c.outputMicrosPerToken,day,c.dailyCalls,day,amount,c.dailyMicros,amount,c.totalMicros),
    env.DB.prepare(`UPDATE ai_budget SET calls=calls+1,reserved_micros=reserved_micros+? WHERE bucket IN (?,'total') AND EXISTS(SELECT 1 FROM ai_reservations WHERE id=?)`).bind(amount,day,id),
    // Commit the job checkpoint and reservation atomically, including across process termination.
    env.DB.prepare("UPDATE ai_jobs SET phase='response_creating',reservation_id=?,updated_at=? WHERE event_id=? AND EXISTS(SELECT 1 FROM ai_reservations WHERE id=?)").bind(id,Date.now(),eventId,id),
  ]);
  if(!r[2].meta.changes)throw new ServiceError('budget_exhausted','Daily call/spend limit or cumulative budget reached');
  return id;
}
export async function settle(env:Env,id:string,input?:number,output?:number) {
  const reservation=await env.DB.prepare('SELECT * FROM ai_reservations WHERE id=?').bind(id).first<{day_bucket:string;reserved_micros:number;state:string;input_rate:number;output_rate:number}>();
  if(!reservation||reservation.state!=='reserved')return;
  const charged=input===undefined||output===undefined?reservation.reserved_micros:Math.ceil(input*reservation.input_rate+output*reservation.output_rate);
  await env.DB.batch([
    env.DB.prepare(`UPDATE ai_budget SET reserved_micros=reserved_micros-?,spent_micros=spent_micros+? WHERE bucket IN (?,'total') AND EXISTS(SELECT 1 FROM ai_reservations WHERE id=? AND state='reserved')`).bind(reservation.reserved_micros,charged,reservation.day_bucket,id),
    env.DB.prepare("UPDATE ai_reservations SET state='charged',charged_micros=?,input_tokens=?,output_tokens=? WHERE id=? AND state='reserved'").bind(charged,input??null,output??null,id),
    ...(charged>reservation.reserved_micros||(input!==undefined&&input>aiConfig(env).maxInputTokens)||(output!==undefined&&output>aiConfig(env).maxOutputTokens)?[env.DB.prepare("UPDATE ai_settings SET value='true' WHERE key='budget_frozen'")]:[]),
  ]);
}
