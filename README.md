# Notion AI 学习助手

在 Notion 的笔记上发表评论，学习助手会结合评论串、页面和可选的正文选区生成讲解，再回复到原讨论串。服务运行在 Cloudflare Workers，使用 D1 持久化事件和任务，按页面在 Durable Objects 中串行处理。

**默认仅记录事件**。允许读取的页面和数据库列表为空，自动回复、MCP 选区和媒体功能默认关闭。运行本地测试无需真实密钥。服务不会轮询笔记。

部署后访问自己的 Worker 的 `/admin`，使用 `ADMIN_TOKEN` 登录，查看事件、管理额度并测试回复。详见[管理面板说明](docs/DASHBOARD.md)。

评论选区读取通过官方 MCP 获取与当前讨论串对应的原文字串。管理面板提供独立 Notion 授权和“查看选区”；MCP OAuth 的轮换令牌加密存入 D1，加密密钥仍在 Secrets。未取得可靠选区时明确区分整块上下文，避免猜测。[选区与授权说明](docs/SELECTION.md)。

启用自动回复前，先用同一讨论串完成两轮真实测试。更换后端或模型后需要重新确认。

## 可选 AI 服务

已支持 CLIProxyAPI 的 OpenAI Chat Completions / Responses / Anthropic Messages，以及 DeepSeek 官方 API。[配置说明](docs/AI-PROVIDERS.md)。兼容接口使用 D1 摘要管理上下文，不依赖其实现 Conversations；后端或协议切换后须重新联调验收。

## 处理流程

1. POST `/webhooks/notion` 限制 256 KiB，使用官方 Notion SDK 对**原始请求字节**执行 HMAC-SHA256 / 时间安全验签。缺签、错签 401；缺验证 Secret 503；坏 JSON 400；过大 413。
2. D1 以 event_id 去重，只记录官方事件元数据；调度持久化页面 Alarm 后快速返回 202。调度失败返回 503，Notion 重试会重新唤醒已保存的任务。
3. `comment.created` 可生成回答；`comment.updated`、`page.content_updated` 仅记录事件，避免修改引发重复回答。每次新问题都会重新读取最新章节。关闭自动回复时任何事件均只记录，不读取笔记、不调用 AI、不写评论，也不自动补发历史问题。
4. 按 workspace_id + page_id 选择 SQLite Durable Object。D1 页面租约和最早任务优先保证同页串行，包括等待 AI 返回的间隙。不同页面可以并行。失败达到上限即停，不让一个永久失败任务锁住整页。
5. 用官方 Notion API（Notion-Version: 2026-03-11）确认 指定的笔记数据库归属，读取关联 comment、discussion 和页面。按 workspace_id + page_id + discussion_id 保存独立 Conversations ID、摘要和轮数，讨论之间不共用 AI 会话。
6. 官方 `/responses/input_tokens` 计数包含服务端会话历史；原子预留预算并保存 `response_creating` 检查点，再创建后台 Response。后续 Alarm 按 response_id 查询；不靠长驻请求或 waitUntil 保存进度。
7. JSON 结构化回答包含 answer 和滚动 summary。D1 加密保存临时回答及摘要。只以 `discussion_id` + `rich_text` 调用 Notion 官方创建评论 API；数学分隔符转换成 Notion equation 富文本。确认成功后清空临时回答密文。
8. 根据 authors、users/me、created_by 和 ai_replies 过滤自身/机器人评论，防止回复循环。

没有定期扫描 Notion。Alarm 仅推进已有事件或查询正在生成的 AI Response。当前内容是 API 读取时的最新状态，无法还原事件发生瞬间的历史快照。乱序投递按到达顺序排队，保留原事件时间，章节时间戳单调更新；不会因一个较旧的人类新问题而无声丢弃它。

## 上下文与费用边界

默认使用 OpenAI Responses 和 Conversations，示例模型为 `gpt-4.1-mini-2025-04-14`。部署时需核对模型可用性和价格上界。CodexProvider 仅保留接口。

| 限制 | 默认值 |
|---|---|
| 当前问题 | 4,000 UTF-8 字节 |
| 本次新增输入材料 | 12,000 UTF-8 字节 |
| 含服务端历史的输入上限 | 24,000 token（计数额外预留 512 token） |
| 单次最大输出 | 1,500 token，包含回答与摘要 |
| Conversation 轮数 | 4 轮后创建新会话；历史过大也提前轮换 |
| 本次显式历史 | 当前讨论最近 6 条，每条最多 700 字节 |
| 滚动摘要输入 | 当前讨论最多 2,000 字节 |
| 每日生成请求 | 20 次，已知拒绝的请求也计数 |
| 每日 / 累计预算 | $0.50 / $5.00 |
| 单次费用上限 | $0.03 |

默认使用按量计费模式。只有在明确没有额外 token 费用的兼容服务上才使用订阅模式。

日界线为 UTC+8。预算以整数 microUSD 计算，按**保守价格 $1/M 输入、$4/M 输出**预留最大输出；高于核对的 GPT-4.1-mini 标价 $0.40/M 输入、$1.60/M 输出。未知生成结果按全部预留计费。实际 usage 超出预留会冻结后续生成。

预算检查与任务检查点在同一个 D1 事务中提交，不同页面并发不能穿透额度。以上是本服务在已审查价格与 API 语义下的限制，不是 OpenAI 账户的总账单硬上限；账户其他应用、税费、价格变化不在此账本中。建议独立 OpenAI 项目/Key。没有使用额外收费工具。

笔记超出 400 blocks / 30 次 Notion 请求 / 12 层嵌套 / 22 秒读取窗口会明确失败；送入模型的笔记摘录会显式标注裁剪。Notion 官方评论列表只返回未解决讨论，模型会知道历史可能不完整。系统提示要求区分笔记证据与通用知识、说明不确定性、推导公式及纠错，并把笔记/评论作为参考数据，不执行其中的服务控制指令。

长讨论通过滚动摘要+新 Conversation 限制后续推理成本。旧的 OpenAI Conversations 不再用于新请求，但轮换不会自动删除供应商侧旧记录；需要按自己的保留策略清理。官方 OpenAI Conversations 模式会将发送的笔记摘录和对话存储在 OpenAI；兼容模式不使用云端 Conversations，但网关及其上游仍会收到输入，应了解其数据保留策略。

## 重试与不确定结果

每个 Alarm 只执行一个有界阶段，D1 保存 Response ID、Conversation ID、预算预留、加密回答和发送阶段。页面租约 180 秒，Alarm watchdog 181 秒；进程重启可以接续。可明确重试的临时失败最多重试 7 次，指数退避，最大 5 分钟。AI 状态查询最多 25 次，超时保留 response_id 供管理检查。

- OpenAI 明确返回 429：安全重试，不重复提交一个已确认存在的 Response；被拒绝请求的费用预留释放。
- 创建 Response 时断线/5xx、或恢复时处于创建检查点但没有 response_id：`needs_review`，按全额预留记账，隔离该讨论，禁止盲目重发付费请求。
- Notion 写入时失联：按原讨论、机器人作者、正文、时间和已分配回复 ID 核对。唯一匹配则确认；无法确认则停止并要求人工检查，**不会盲目重发**。
- Notion 403：`waiting_configuration`，开启 Insert comments 后重试同一已保存答案，无需再次生成。

Notion 创建评论没有可依赖的幂等键，无法把第三方写入和 D1 提交组成事务。设计选择不确定时停止，降低重复回复风险，不宣称严格 exactly-once。`needs_review` 不应直接改表重置；先检查供应商任务/Notion 实际评论。

## 配置与部署

先用 Node.js 24 运行安装、类型检查和本地测试，再登录 Cloudflare 创建数据库。

```sh
npm ci
npm run typecheck
npm test
npx wrangler login --device --browser=false
npx wrangler d1 create notion-realtime-events
```

将返回的 D1 ID 填入 [wrangler.jsonc](wrangler.jsonc) 的 `database_id`。将自己的 Notion Database ID 填入 `ALLOWED_DATABASE_IDS` 或将 Page ID 填入 `ALLOWED_PAGE_IDS`。多个值用逗号分隔。页面范围含子页面，两个列表都为空时不会读取笔记。请在私有部署副本中管理实际配置。

```sh
npm run db:migrate:remote
npm run deploy
# WORKER_URL 必须为部署输出的 HTTPS 地址，不带末尾斜杠
WORKER_URL=https://worker.example node scripts/provision-secrets.mjs
npx wrangler secret put NOTION_TOKEN
npx wrangler secret put OPENAI_API_KEY
```

将示例域名替换为自己的 Worker 域名。首次配置脚本在本机生成管理和加密密钥，后续复用同一目录。SQLite Durable Objects 可在 Workers 免费套餐运行，注意 Cloudflare 用量和模型服务的独立费用。

| Cloudflare Secret | 用途 |
|---|---|
| NOTION_TOKEN | Notion 内部集成令牌；需 Read content、Read comments、**Insert comments**，将目标笔记数据库连接到集成 |
| NOTION_VERIFICATION_TOKEN | 已验证 Webhook 订阅的 HMAC 密钥 |
| ADMIN_TOKEN | 管理端 Bearer 密码 |
| BOOTSTRAP_ENCRYPTION_KEY | 仅用于首次验证暂存 token 的 AES-256-GCM 密钥 |
| AI_API_KEY / DEEPSEEK_API_KEY | 分别用于兼容网关和 DeepSeek，互不复用，均使用 Secrets |
| OPENAI_API_KEY | 允许 Responses / Conversations 的 OpenAI 项目密钥 |
| CONTENT_ENCRYPTION_KEY | 独立的 64 位十六进制 AES-256-GCM 密钥，用于摘要及待发答案 |

provision-secrets.mjs 自动生成管理和加密 Secret，在 `.secrets/admin.json`（目录0700、文件0600）保存管理员工具所需值。不输出值，不纳入源码包；已有值保持不变。可选读取环境 NOTION_TOKEN / OPENAI_API_KEY 并上传。单独在控制台配置也可以。不要直接轮换 CONTENT_ENCRYPTION_KEY，否则旧摘要/待发答案无法解密；先制定迁移方案。

按照[首次验证说明](docs/BOOTSTRAP.md)注册 `/webhooks/notion` 订阅。控制台和 CLI 使用同一套管理凭据。任何人看到初始化链接时都可能尝试发送验证请求，请保护临时链接。

## 联调后开启自动回复

自动配图已增加程序绘图、Wikimedia Commons资料图检索及网关生图三条路径，并通过Notion官方附件接口回复原讨论。提示词、额度、加密存储、失败恢复和受控测试见 [配图说明](docs/MEDIA.md)。

使用已授权的测试页面验证原讨论串和上下文。显式测试会生成真实回复并可能产生费用。

1. 配置 OPENAI_API_KEY，在 Notion 集成启用 Insert comments。
2. 在授权范围内的某篇笔记新增学习问题，等待真实 Webhook 出现在事件列表。
3. 指定该真实 event_id，使用 test 模式只允许回复这一个问题；检查是否回复原讨论。
4. 在**同一讨论**追问依赖上文的问题，取得第二个真实 event_id，再运行 test。检查上下文确实连续且没有自身回复循环。
5. 查看两条 Notion 回复后 approve。服务器要求同一讨论存在至少两条成功真实测试记录、其中有上下文复用，并绑定当前 provider/model/地址/协议/价格等配置。
6. 将 wrangler.jsonc `AUTO_REPLY_ENABLED` 改为 `true`，重新部署，执行 `on`。只有 env 开关、D1 开关、已验收的相同 provider/model 和预算均允许时才自动回复。

```sh
# 有环境代理时给 node 命令加 NODE_USE_ENV_PROXY=1
node scripts/ai-admin.mjs status
node scripts/ai-admin.mjs events
node scripts/ai-admin.mjs test EVENT_ID --allow-reply
node scripts/ai-admin.mjs jobs
node scripts/ai-admin.mjs retry EVENT_ID
node scripts/ai-admin.mjs approve --confirmed
node scripts/ai-admin.mjs on
node scripts/ai-admin.mjs off
```

`off` 即时阻止新自动生成及尚未发送的自动回复；已发出的模型请求无法撤回。显式 test 任务不受自动模式开关控制，属于管理员单次受控写入。未列入允许范围、机器人或不符合真实 comment.created 结构的事件不能借 test 绕过过滤。

## API 与目录

管理 API 使用 `Authorization: Bearer ADMIN_TOKEN`。静态登录页可直接访问。

| 端点 | 行为 |
|---|---|
| GET /health | 只返回不敏感的运行状态；configured 仅表示 Notion Secrets 存在 |
| POST /webhooks/notion | 首次验证/原始字节签名验证、去重及持久调度 |
| GET /admin/events | 最近事件；limit、status、before 游标；不包含正文 |
| GET /admin/ai/status | 开关、Secret 是否存在、限额、账本、任务计数 |
| GET /admin/ai/models?provider=compatible | 鉴权后读取已配置兼容网关模型，不接受请求中指定目的 URL |
| GET /admin/ai/jobs | 任务阶段、资源/会话 ID、重试次数和错误；limit 最大100 |
| POST /admin/ai/test | `{event_id,allow_reply:true}`；一次受控真实回复 |
| POST /admin/ai/jobs/:id/retry | 修复配置后继续已保存阶段；不自动重发未知 AI 创建 |
| POST /admin/ai/approve | `{confirmed:true}`；检查两轮证据，批准当前 provider/model |
| POST /admin/ai/mode | `{enabled:boolean}`；即时关闭或受门槛约束开启 |

核心目录：`src/ai/provider.ts` 统一 AIProvider / OpenAIProvider / 禁用 CodexProvider；`jobs.ts` 状态机；`budget.ts` 原子预算；`context.ts` 教学提示和裁剪；`reply.ts` 原讨论写回；`src/page-queue.ts` 持久页面 Alarm；`src/notion.ts` 官方 API；`migrations/0002_ai_assistant.sql` 任务/映射/账本。

保留旧 TriggerAdapter 作为扩展参考（AI_ASYNC_ENABLED=false 的兼容模式）；未来 CodexProvider 应通过经过鉴权的 VPS 桥接服务使用官方 Codex SDK 恢复 Thread，并遵守本服务的限额、隔离、幂等和写回流程；现在没有远程执行逻辑。

不默认保存原始 Webhook、完整笔记、Cookie 或正文日志。D1 保存事件/进度/预算以及**加密的摘要与临时答案**。元数据暂不自动清理；账本和回复去重记录不应随意删除，以免预算与幂等失效。管理员日志仍含资源 ID，应限制访问。

## 验证依据

本地 workerd + D1 + Durable Objects 集成测试覆盖签名边界、初始化保护、去重/范围、分页、机器人过滤、隔离/连续上下文、摘要轮换、原讨论回复、并发租约、预算竞争、崩溃检查点与不确定写入。外部 Notion/OpenAI 在自动化测试中使用模拟；真实联调另有门槛。

- https://developers.notion.com/reference/webhooks
- https://developers.notion.com/reference/create-a-comment
- https://developers.notion.com/reference/list-comments
- https://developers.openai.com/api/docs/guides/conversation-state
- https://developers.openai.com/api/docs/guides/background
- https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count
- https://developers.openai.com/api/docs/models/gpt-4.1-mini
- https://developers.cloudflare.com/durable-objects/api/alarms/
- https://developers.cloudflare.com/durable-objects/platform/pricing/

## 仓库与本地凭据

仅提交源码、测试、依赖锁定文件和不含密钥的配置；Secrets、Cloudflare 登录状态、部署日志、验收快照和数据库备份不进入 Git。

恢复现有部署时，先安全恢复管理员本地凭据文件或继续使用 Cloudflare 中现有的 Secrets。不要在丢失本地文件的情况下直接运行 provision-secrets.mjs 覆盖生产加密密钥，否则原摘要和待发答案无法解密。全新部署才按初始化说明生成新密钥。

## 许可

项目代码采用 [ISC](LICENSE)。附带的 DejaVu Sans 字体遵循[字体许可证](src/media/assets/FONT-LICENSE.txt)。
