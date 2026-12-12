#!/usr/bin/env node
import {randomBytes} from 'node:crypto';
import {mkdir,readFile,writeFile,chmod} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
const file='.secrets/admin.json';
await mkdir('.secrets',{recursive:true,mode:0o700});await chmod('.secrets',0o700);
let existing;
try {existing=JSON.parse(await readFile(file,'utf8'))} catch(error) {if(error.code!=='ENOENT')throw error}
const config=existing??{url:process.env.WORKER_URL,ADMIN_TOKEN:randomBytes(32).toString('hex'),BOOTSTRAP_ENCRYPTION_KEY:randomBytes(32).toString('hex')};
if(!config.url || !config.url.startsWith('https://') || new URL(config.url).origin!==config.url)throw Error('Set WORKER_URL to your HTTPS Worker origin without a trailing slash.');
config.CONTENT_ENCRYPTION_KEY??=randomBytes(32).toString('hex');
await writeFile(file,JSON.stringify(config),{mode:0o600});await chmod(file,0o600);
const secrets={ADMIN_TOKEN:config.ADMIN_TOKEN,BOOTSTRAP_ENCRYPTION_KEY:config.BOOTSTRAP_ENCRYPTION_KEY,CONTENT_ENCRYPTION_KEY:config.CONTENT_ENCRYPTION_KEY};
if(process.env.NOTION_TOKEN)secrets.NOTION_TOKEN=process.env.NOTION_TOKEN;
for(const name of ['OPENAI_API_KEY','AI_API_KEY','DEEPSEEK_API_KEY'])if(process.env[name])secrets[name]=process.env[name];
const result=spawnSync('./node_modules/.bin/wrangler',['secret','bulk'],{input:JSON.stringify(secrets),encoding:'utf8',stdio:['pipe','pipe','pipe']});
if(result.status!==0){console.error('Secret upload failed (values were not printed). Check Wrangler authentication.');process.exit(1)}
console.log('Admin and encryption Secrets uploaded. Local admin access file: .secrets/admin.json (0600).');
if(!process.env.NOTION_TOKEN)console.log('NOTION_TOKEN not available in this environment; configure it separately with Wrangler secret put or Cloudflare dashboard.');
