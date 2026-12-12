const $ = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
let token = '', session = 0, snapshot, events = [], cursor = null, dirty = false;
const labels = {done:'已完成',processed:'已处理',record_only:'仅记录',queued:'已排队',running:'处理中',retry:'等待重试',waiting_ai:'模型处理中',reply_unknown:'回复待核对',failed:'失败',needs_review:'需人工核对',waiting_configuration:'待配置',budget_blocked:'额度受限',paused:'已暂停',ignored_bot:'忽略机器人',ignored_scope:'范围外',uploaded:'已上传',planned:'待处理',ready:'已绘制',creating:'生成中',upload_created:'待上传',reply_sending:'回复中'};
const errors = {unauthorized:'管理员令牌无效，请重新输入。',configuration_conflict:'配置已被其他会话修改，或任务状态发生变化。请刷新后重新保存。',profile_change_confirmation_required:'请先勾选计费核对与两轮验收确认。',jobs_in_progress:'有任务正在处理，请等待完成后再保存配置。',provider_secret_missing:'目标服务尚未配置密钥。请在 Cloudflare Secrets 添加后刷新。',real_two_turn_same_discussion_test_required:'当前模型配置尚缺同一讨论串的两轮真实回复和上下文证据，请先完成受控测试。',provider_profile_not_approved:'当前模型配置尚未完成验收批准。',production_gate_or_deployment_switch_closed:'自动回复的验收或部署开关未开启。',ambiguous_ai_creation_requires_provider_reconciliation:'模型请求结果未知，请先在提供方核对，不能自动重复生成。',provider_config_changed:'该任务属于旧配置，请恢复原模型配置再处理。',test_not_replayable:'该事件已有生成或回复，不能再次作为新测试。',budget_frozen:'预算已冻结，需要先核对提供方用量。',missing_ai_price_ceiling:'请填写已核对的输入和输出 token 价格上界。',reservation_exceeds_limit:'输入与输出的最大预留费用超过预算，请减少 token 或核对费用上限。'};
const date = value => value ? new Date(value).toLocaleString('zh-CN',{hour12:false}) : '—';
const short = value => value ? String(value).slice(0,8)+'…' : '—';
const text = (id,value) => { $(id).textContent = value ?? '—'; };
function el(tag,content,className) {const node=document.createElement(tag);if(content!==undefined)node.textContent=content;if(className)node.className=className;return node;}
function notice(message,bad=false) {text('notice',message);$('notice').className='notice'+(bad?' error':'');$('notice').hidden=false;}
function logout() {
 token='';session++;snapshot=undefined;events=[];cursor=null;dirty=false;
 $('console').hidden=true;$('login').hidden=false;$('admin-token').value='';$('login-error').textContent='';
 $('detail-dialog').close();$('detail-body').textContent='';$('notice').hidden=true;$('settings-form').reset();$('notion-authorize').hidden=true;$('notion-authorize').removeAttribute('href');
 for(const id of ['events-table','jobs-table','recent-jobs','media-table','model-options'])$(id).replaceChildren();
 for(const id of ['current-model','current-endpoint','current-provider','stat-calls','stat-spent','stat-done','stat-attention'])text(id,'—');
}
async function api(path,body) {
 const epoch=session;
 const r=await fetch(path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30000)});
 const data=await r.json();
 if(epoch!==session)throw new Error('登录状态已变化，请重新登录。');
 if(!r.ok){if(r.status===401)logout();throw new Error(errors[data.error]??data.message??('请求未完成：'+(data.error??r.status)));}
 return data;
}
async function run(button,fn) {
 button.disabled=true;
 try{await fn();}catch(error){notice(error.message||'网络请求失败，请重试。',true);}finally{button.disabled=false;}
}
function badge(value) {const node=el('span',labels[value]??value,'badge');if(['failed','needs_review','reply_unknown','waiting_configuration'].includes(value))node.classList.add('bad');else if(!['done','processed','uploaded','ignored_bot'].includes(value))node.classList.add('warn');return node;}
function action(label,fn) {const b=el('button',label,'text-button');b.type='button';b.addEventListener('click',()=>run(b,fn));return b;}
function details(title,data) {text('detail-title',title);text('detail-body',JSON.stringify(data,null,2));$('detail-dialog').showModal();}
function table(target,columns,rows) {
 const container=$(target);container.replaceChildren();
 if(!rows.length){container.append(el('p','这里还没有记录。新的笔记事件会显示在这里。','empty'));return;}
 const t=el('table'),head=el('thead'),tr=el('tr'),body=el('tbody');
 for(const [title] of columns)tr.append(el('th',title));head.append(tr);
 for(const row of rows){const line=el('tr');for(const [,render] of columns){const cell=el('td'),value=render(row);cell.append(value instanceof Node?value:document.createTextNode(String(value??'—')));line.append(cell);}body.append(line);}
 t.append(head,body);container.append(t);
}
function renderJobs(target,rows) {
 table(target,[['时间',r=>date(r.created_at)],['事件',r=>{const s=el('span',short(r.event_id),'mono');s.title=r.event_id;return s;}],['状态',r=>badge(r.status)],['处理阶段',r=>r.phase],['操作',r=>{
  const group=el('div',undefined,'table-actions');group.append(action('详情',()=>details('任务详情',r)));
  if(r.reply_comment_id)group.append(action('核对回复',async()=>details('原讨论串回复',await api('/admin/ai/replies/'+r.event_id))));
  if(['failed','waiting_configuration','budget_blocked','paused','needs_review'].includes(r.status))group.append(action('重试',async()=>{
   if(!confirm('重新调度此任务？结果不明的模型创建仍会被服务器拒绝，不会盲目重复生成。'))return;
   await api('/admin/ai/jobs/'+r.event_id+'/retry',{});notice('任务已重新调度。');await refresh();
  }));return group;
 }]],rows);
}
function renderEvents() {
 table('events-table',[['接收时间',r=>date(r.received_at)],['事件类型',r=>r.event_type],['状态',r=>badge(r.status)],['页面',r=>el('span',short(r.page_id),'mono')],['操作',r=>{
  const group=el('div',undefined,'table-actions');group.append(action('详情',()=>details('Webhook 事件',r)));
  if(r.event_type==='comment.created')group.append(action('查看选区',async()=>details('评论选区（实时读取）',await api('/admin/ai/selection/'+r.event_id))));
  if(r.event_type==='comment.created'&&!['ignored_bot','ignored_scope','processed','queued'].includes(r.status))group.append(action('受控回复',async()=>{
   if(!confirm('使用当前模型对这条真实评论生成并发送一条回复？这会消耗额度，并写入原 Notion 讨论串。'))return;
   await api('/admin/ai/test',{event_id:r.event_id,allow_reply:true});notice('已安排受控回复。请稍后刷新任务并核对原讨论串。');await refresh();
  }));return group;
 }]],events);
 $('load-more-events').disabled=!cursor;
}
function render() {
 const {status:s,config:c,jobs,media,notion}=snapshot;
 const connection=notion.connection??{},authorized=connection.authorized===true;
 text('notion-state',authorized?'已授权':'待授权 / 待读取');$('notion-state').className='badge'+(authorized?'':' warn');
 text('notion-hint',authorized?'官方 MCP 已连接。新评论会优先读取对应的选中文字。':'选区读取需要单独的 Notion MCP 授权；未授权时只提供能确认的正文块，并明确选区缺失。');
 $('connect-notion').disabled=!notion.oauth_enabled;$('disconnect-notion').disabled=!notion.oauth_enabled;
 const day='day:'+new Date(Date.now()+8*3600000).toISOString().slice(0,10),usage=s.budgets.find(b=>b.bucket===day)??{calls:0,spent_micros:0,reserved_micros:0};
 const limit=s.limits?.dailyCalls??20;
 text('stat-calls',usage.calls+' / '+limit);$('call-progress').max=limit;$('call-progress').value=usage.calls;
 text('stat-spent','$'+(usage.spent_micros/1e6).toFixed(4));
 text('stat-billing',s.limits?.billingMode==='subscription'?'订阅转发；固定订阅费另计':'已预留 $'+(usage.reserved_micros/1e6).toFixed(4));
 text('stat-done',s.jobs.find(j=>j.status==='done')?.count??0);
 text('stat-attention',s.jobs.filter(j=>['failed','needs_review','waiting_configuration','budget_blocked','paused','reply_unknown'].includes(j.status)).reduce((n,j)=>n+j.count,0));
 text('current-model',s.model);text('current-provider',s.provider==='deepseek'?'DeepSeek 官方 · 按 token 计费':s.provider==='compatible'?'CLIProxyAPI / 兼容网关':'OpenAI 官方');
 text('current-endpoint',s.base_url);text('current-protocol',s.protocol);text('current-secret',s.provider_key_configured?'已配置 Secret':'未配置');
 text('current-source',c.source==='dashboard'?'控制台 · D1 持久配置':'Wrangler 部署配置');
 text('mode-badge',s.automatic_replies?'自动回复运行中':'仅记录 / 自动回复已暂停');$('mode-badge').className='badge'+(s.automatic_replies?'':' warn');
 text('toggle-mode',s.automatic_replies?'暂停回复':'开启回复');
 text('media-state',media.enabled?'按需配图已开启 · 每次最多 1 张':'已关闭 · 仅回复文字与公式');
 text('image-limit','生图最多 '+media.image_daily_limit+' 次 / 日');
 text('gate-note',!s.configuration_valid?'配置需要修正：'+s.configuration_error?.message:s.budget_frozen?'预算已冻结，请核对模型用量。':s.automatic_replies?'Webhook 验签、事件去重和机器人过滤均继续生效。':'新模型须完成同一讨论串两轮真实回复验收，再批准并开启自动回复。');
 renderJobs('recent-jobs',jobs.slice(0,5));renderJobs('jobs-table',jobs);renderEvents();
 table('media-table',[['时间',r=>date(r.created_at)],['类型',r=>({diagram:'程序绘图',search:'资料搜图',generate:'AI 生图'}[r.kind]??r.kind)],['状态',r=>badge(r.status)],['文件大小',r=>r.byte_length?(r.byte_length/1024).toFixed(1)+' KiB':'—'],['操作',r=>action('详情',()=>details('媒体状态',r))]],media.assets);
 text('last-refresh','最近刷新 '+new Date().toLocaleTimeString('zh-CN',{hour12:false}));
}
const defaults={AI_API_PROTOCOL:'chat_completions',AI_BILLING_MODE:'metered',AI_JSON_MODE:'json_object',AI_CHAT_MAX_TOKENS_FIELD:'max_completion_tokens',DEEPSEEK_THINKING:'enabled',DEEPSEEK_REASONING_EFFORT:'high',AI_DAILY_CALL_LIMIT:'20',AI_DAILY_USD_LIMIT:'0.50',AI_TOTAL_USD_LIMIT:'5.00',AI_CALL_USD_LIMIT:'0.03',AI_MAX_INPUT_BYTES:'12000',AI_MAX_INPUT_TOKENS:'24000',AI_MAX_OUTPUT_TOKENS:'1500',AI_CONVERSATION_TURNS:'4',AI_MEDIA_ENABLED:'false'};
function fillForm() {
 const settings={...defaults,...snapshot.config.effective},form=$('settings-form');
 for(const control of form.elements)if(control.name)control.value=settings[control.name]??'';
 $('confirm-profile').checked=false;dirty=false;providerHint();
 text('config-source',snapshot.config.source==='dashboard'?'D1 · REV '+snapshot.config.revision:'WRANGLER DEFAULTS');
}
function providerHint() {
 const deep=$('provider').value==='deepseek',p=snapshot.config.providers.find(p=>p.id===$('provider').value);
 text('provider-hint',(deep?'https://api.deepseek.com/v1 · DEEPSEEK_API_KEY':'网关 '+snapshot.config.gateway_base_url+' · AI_API_KEY')+' · '+(p?.key_configured?'密钥已配置':'尚未配置，请到 Cloudflare Secrets 添加'));
 $('protocol').disabled=deep;$('token-field').disabled=deep;$('billing').disabled=deep;$('thinking').disabled=!deep;$('effort').disabled=!deep||$('thinking').value==='disabled';
 const metered=deep||$('billing').value==='metered';
 for(const id of ['input-price','output-price']){$(id).required=metered;$(id).disabled=!metered;}
 $('load-models').disabled=!p?.key_configured||!['deepseek','compatible'].includes($('provider').value);
}
function deepseekPrices() {
 if($('provider').value!=='deepseek')return;
 const prices={'deepseek-flash':['0.3','1.2'],'deepseek-v4-pro':['1.32','3.96']}[$('model').value];
 $('input-price').value=prices?.[0]??'';$('output-price').value=prices?.[1]??'';
}
async function refresh(updateForm=false,initialStatus) {
 const epoch=session;
 const [status,config,jobData,eventData,media,notion]=await Promise.all([initialStatus??api('/admin/ai/status'),api('/admin/ai/config'),api('/admin/ai/jobs?limit=100'),api('/admin/events?limit=25'),api('/admin/ai/media'),api('/admin/ai/notion')]);
 if(epoch!==session)return;
 snapshot={status,config,jobs:jobData.jobs,media,notion};events=eventData.events;cursor=eventData.next_cursor;render();
 if(updateForm)fillForm();
}
function showView(view) {for(const page of all('[data-page]'))page.hidden=page.dataset.page!==view;for(const nav of all('[data-view]')){if(nav.dataset.view===view)nav.setAttribute('aria-current','page');else nav.removeAttribute('aria-current');}window.scrollTo({top:0,behavior:'instant'});}
for(const nav of all('[data-view]'))nav.addEventListener('click',()=>showView(nav.dataset.view));
for(const go of all('[data-go]'))go.addEventListener('click',()=>showView(go.dataset.go));
$('login-form').addEventListener('submit',async e=>{
 e.preventDefault();$('login-button').disabled=true;text('login-error','');token=$('admin-token').value;session++;
 try{const status=await api('/admin/ai/status');await refresh(true,status);$('admin-token').value='';$('login').hidden=true;$('console').hidden=false;showView('overview');}
 catch(error){token='';text('login-error',error.message||'连接失败，请重试。');}finally{$('login-button').disabled=false;}
});
$('logout').addEventListener('click',logout);
$('refresh').addEventListener('click',()=>run($('refresh'),async()=>{if(dirty&&!confirm('刷新将丢弃尚未保存的设置，继续？'))return;await refresh(true);notice('已读取最新状态。');}));
$('toggle-mode').addEventListener('click',()=>run($('toggle-mode'),async()=>{
 const enabled=!snapshot.status.automatic_replies;
 if(!confirm(enabled?'开启自动回复？真实的新评论将发送到当前模型并在原讨论串回复。':'暂停自动回复？新评论仍会接收并记录。'))return;
 await api('/admin/ai/mode',{enabled});await refresh();notice(enabled?'自动回复已开启。':'自动回复已暂停。');
}));
$('settings-form').addEventListener('input',()=>{dirty=true;});
$('provider').addEventListener('change',()=>{
 const deep=$('provider').value==='deepseek';
 if(deep){$('model').value='deepseek-flash';$('protocol').value='chat_completions';$('billing').value='metered';$('json-mode').value='json_object';$('token-field').value='max_tokens';$('thinking').value='enabled';$('effort').value='high';deepseekPrices();}
 else {const d={...defaults,...snapshot.config.deployment};for(const [id,key] of [['model','AI_MODEL'],['protocol','AI_API_PROTOCOL'],['billing','AI_BILLING_MODE'],['json-mode','AI_JSON_MODE'],['token-field','AI_CHAT_MAX_TOKENS_FIELD'],['input-price','AI_INPUT_USD_PER_MILLION'],['output-price','AI_OUTPUT_USD_PER_MILLION']])$(id).value=d[key]??'';}
 $('model-options').replaceChildren();providerHint();
});
$('model').addEventListener('change',deepseekPrices);
$('billing').addEventListener('change',providerHint);$('thinking').addEventListener('change',providerHint);
$('load-models').addEventListener('click',()=>run($('load-models'),async()=>{
 const result=await api('/admin/ai/models?provider='+encodeURIComponent($('provider').value));
 $('model-options').replaceChildren(...result.models.map(m=>{const o=el('option');o.value=typeof m==='string'?m:m.id;return o;}));
 notice('已读取 '+result.models.length+' 个模型，请在模型 ID 输入框选择。读取列表不产生生成调用。');
}));
$('settings-form').addEventListener('submit',e=>{e.preventDefault();run($('save-config'),async()=>{
 const overrides={};for(const control of $('settings-form').elements)if(control.name&&control.value!=='')overrides[control.name]=control.value;
 const r=await api('/admin/ai/config',{revision:snapshot.config.revision,overrides,confirm_profile_change:$('confirm-profile').checked});
 await refresh(true);notice(r.requires_acceptance?'设置已保存。模型配置已变化，自动回复暂停；请完成两轮真实讨论验收。':'设置已保存。当前模型验收状态保留。');
});});
$('reset-config').addEventListener('click',()=>run($('reset-config'),async()=>{
 if(!confirm('恢复 Wrangler 部署中的默认配置？若模型配置变化，自动回复将暂停并需要批准。'))return;
 await api('/admin/ai/config',{revision:snapshot.config.revision,overrides:{},confirm_profile_change:true});await refresh(true);notice('已恢复部署配置。请核对验收状态后再开启自动回复。');
}));
$('export-config').addEventListener('click',()=>{
 const content=JSON.stringify({vars:snapshot.config.effective},null,2)+'\n',url=URL.createObjectURL(new Blob([content],{type:'application/json'})),a=el('a');
 a.href=url;a.download='notion-worker-vars.json';document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
});
$('approve-profile').addEventListener('click',()=>run($('approve-profile'),async()=>{
 if(!confirm('确认已人工核对同一讨论串的两轮回复、上下文和内容？服务器仍会检查真实验收证据。'))return;
 await api('/admin/ai/approve',{confirmed:true});await refresh();notice('当前配置已批准，可在概览开启自动回复。');
}));
$('load-more-events').addEventListener('click',()=>run($('load-more-events'),async()=>{
 if(!cursor)return;const data=await api('/admin/events?limit=25&before='+encodeURIComponent(cursor));events.push(...data.events);cursor=data.next_cursor;renderEvents();
}));
$('close-detail').addEventListener('click',()=>$('detail-dialog').close());
$('connect-notion').addEventListener('click',()=>run($('connect-notion'),async()=>{
 const result=await api('/admin/ai/notion/connect',{confirm_connect:true});
 const u=new URL(result.authorization_url);if(u.origin!=='https://mcp.notion.com'||u.pathname!=='/authorize')throw new Error('Notion 授权链接无效。');
 $('notion-authorize').href=u.href;$('notion-authorize').hidden=false;notice('授权链接已生成，10分钟有效。点击“前往 Notion 授权”，完成后返回这里刷新。');
}));
$('disconnect-notion').addEventListener('click',()=>run($('disconnect-notion'),async()=>{
 if(!confirm('删除当前 OAuth 令牌并停止精确选区读取？Webhook 与原有评论回复仍保留。'))return;
 await api('/admin/ai/notion/disconnect',{confirm_disconnect:true});$('notion-authorize').hidden=true;$('notion-authorize').removeAttribute('href');await refresh();notice('已删除保存的 OAuth 凭据。需要撤销 Notion 端的授权时，请在 Notion 的连接设置中移除该客户端。');
}));
