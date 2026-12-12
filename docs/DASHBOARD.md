# 学习助手管理面板

在自己的 Worker 地址后加 `/admin`。

使用 Worker 的 `ADMIN_TOKEN` Secret 登录。它与 Notion Key、网关 Key、DeepSeek Key 都不同。浏览器只把令牌保存在当前标签页的内存中；刷新/退出后重新输入，不写入 URL、Cookie、LocalStorage 或 SessionStorage。如果忘记管理员令牌，在 Cloudflare 控制台更新 `ADMIN_TOKEN` Secret，并同步你自己的管理脚本凭据。不要把模型 Key 当作登录密码。

登录页面与静态代码可以公开加载，但不包含工作空间数据。所有状态、事件、任务和配置 API 继续验证 Bearer ADMIN_TOKEN。静态资源使用严格 CSP、禁止内嵌与框架加载、禁用缓存和 Referrer；管理 POST 拒绝不同 Origin。界面仅用 textContent/DOM API 展示模型名、错误和诊断，不把响应中的内容当 HTML 执行。

## 功能

- 运行概览：当前模型与协议、今日调用及费用、失败任务计数、自动回复开关。
- 模型与设置：切换 DeepSeek 官方 / 已配置兼容网关，读取模型列表，修改思考强度、计费、额度、上下文与配图开关。
- Webhook 事件：最近25条，按游标加载更早记录。仅记录的真实评论可显式安排受控回复。
- 评论选区：在“模型与设置”连接官方 Notion MCP；在事件行“查看选区”实时读取原文，区分精确选区、整个正文块和读取失败。该检查不调用模型或发送回复，详见 [SELECTION.md](SELECTION.md)。
- 处理任务：最近100条、处理进度和错误详情、从 Notion 重新核对已确认回复、重试可恢复任务。服务器继续拒绝未知生成结果的盲目重发。
- 配图记录：最近30项状态、类型、上传/回复ID与错误；不公开图片下载地址。

运行数据在登录/手动刷新时读取；面板不使用后台定时轮询。Notion 评论仍通过官方 Webhook 驱动。

## 从当前网关切换到 DeepSeek 官方

1. 在 Cloudflare Worker 的 Settings → Variables and Secrets 配置 `DEEPSEEK_API_KEY`。
2. 在面板“模型与设置”选择“DeepSeek 官方 API”。预设为 `deepseek-flash`、Chat Completions、JSON Object、思考开启/high、`max_tokens`、按量计费。可读取模型列表确认账户可用ID。
3. 核对价格与预算。2026-10-21 官方美元/百万 token 的峰时、缓存未命中价格为 Flash 输入0.30/输出1.20，Pro 输入1.32/输出3.96。预设使用较高峰时价作上界，不依赖缓存命中；价格改变后请更新，不是供应商锁价承诺。来源：https://api-docs.deepseek.com/quick_start/pricing 。其他模型不得套用这些价格。
4. 保存前勾选计费核对与验收确认。模型、协议、端点、思考或相关限额变化会让自动回复暂停。已有运行中任务时拒绝保存，避免把原响应交给不同后端。
5. 在 Notes 真实笔记新增问题，从“Webhook 事件”安排受控回复；核对后在原串追问，再安排一次受控回复。在任务中用“核对回复”确认原串、机器人作者和内容。两轮必须是当前配置且有连续上下文。
6. 点击“已核对两轮回复，批准当前配置”，将部署变量 AUTO_REPLY_ENABLED 设为 true 并重新部署，再到概览“开启回复”。原有验收与预算检查保留，不提供绕过入口。

保存设置后才会切换提供方。若配置了固定生图网关，请单独核对图片服务的密钥和价格。

## 配置持久化与部署同步

设置以非敏感 JSON 存在既有 `ai_settings.runtime_config_v1` 中，无需新 D1 迁移。Worker 请求和每次 Durable Object Alarm 都读取相同设置；revision 比较和事务避免两个页面互相覆盖。预算历史保持原单价与费用，不重算。

优先级：Cloudflare Secrets 不受面板影响；允许修改的 D1 配置覆盖 Wrangler vars，未覆盖的使用部署默认值。URL、密钥、Notion 白名单、加密密钥、部署自动回复总开关和固定生图网关不能在面板编辑。需要更换兼容 API 地址时修改 Wrangler/Cloudflare 的部署变量，然后重新验收，避免浏览器把现有 Key 发到任意 URL。

“导出非敏感配置”下载 `{vars:{...}}`，可以合并进 `wrangler.jsonc` 的 vars。它不是完整 Wrangler 文件，不包含 Secret、数据库绑定或整个部署配置。“恢复部署配置”清空运行时覆盖并保留 revision；若配置指纹改变仍须批准。之后的部署不会自动清除仍存在的 D1 覆盖。

CLIProxyAPI 接 DeepSeek 官方 Key 的方式见 [AI-PROVIDERS.md](AI-PROVIDERS.md)。网关使用它自己的上游 Key，Worker 仍用网关 Key；上游 DeepSeek 按量费用需要单独计入。

## 本地验证

```sh
npm run typecheck
npm test
# 启动本地 Worker 后，在另一个终端运行；浏览器测试全部使用模拟管理API。
npx wrangler dev --local --port 8788
python scripts/test-dashboard-browser.py
```

浏览器测试需要 Python Playwright 和 `/usr/bin/chromium`，覆盖1440px桌面和390px手机、登录失败/成功、模型切换提交、列表读取、安全文本渲染、样式实际生效、退出与不持久化令牌。后端测试使用本地 D1，覆盖鉴权、费用与凭据限制、并发配置、运行中任务互斥和验收暂停。
