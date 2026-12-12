import sql from '../../migrations/0005_media.sql';
import {Env} from '../types';
/** Fixed additive schema only; no caller-supplied SQL is accepted. */
export async function initializeMedia(env:Env) {
 const statements=sql.replaceAll('CREATE TABLE ','CREATE TABLE IF NOT EXISTS ').replaceAll('CREATE INDEX ','CREATE INDEX IF NOT EXISTS ').split(';').map(s=>s.trim()).filter(Boolean).map(s=>env.DB.prepare(s));
 const tracked=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='d1_migrations'").first();
 if(tracked)statements.push(env.DB.prepare("INSERT INTO d1_migrations(name) SELECT '0005_media.sql' WHERE NOT EXISTS(SELECT 1 FROM d1_migrations WHERE name='0005_media.sql')"));
 await env.DB.batch(statements);
 return {initialized:true,migration:'0005_media.sql'};
}
