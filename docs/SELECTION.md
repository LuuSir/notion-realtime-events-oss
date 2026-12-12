# Notion 评论选区读取

选区读取使用 Notion 官方托管 MCP：`https://mcp.notion.com/mcp`。普通 REST 评论接口仍用于 Webhook 关联、Notes 范围验证、人类/机器人身份检查和讨论串回复；MCP 只执行 `fetch` / `notion-fetch`，请求指定页面的 `include_discussions:true`，不执行页面或模型提供的工具名。

## 模型能看到什么

每个新问题都先验证评论所属页面及 Notes 白名单，再读取页面正文和对应讨论串的选区。根据官方增强 Markdown 的 `<content>` 中 `<span discussion-urls="discussion://page/block/discussion">` 提取选中文字，同时核对 page_id、discussion_id 和 REST 能提供的 block_id。

- `exact`：官方原文 span，可用于回答“这句话是什么意思”。保留文字、公式及内嵌文本，明确标记裁剪。
- `block_only`：仅定位到 REST 父块，整块不能冒充精确选区。
- `not_found` / `ambiguous` / `unavailable` / `not_configured`：此次没有拿到可靠选区，不推断用户选中了什么。

`text-context` 可能是缩略预览，不拿它冒充完整选区；代码示例里的伪 span 也不作为原文锚点。选区不存在时，不声称该讨论没有选区，只报告此次读取结果。长选区最多读取4000 UTF-8字节，模型输入中最多2500 JSON字节，正文与历史优先给选区让出空间，整体仍受原输入限额约束。这里只识别原文字串，不提供字符偏移量或自动正文修改。

模型输入新增 `comment_anchor`，包含状态、来源、块ID、选中文字、裁剪标记及必要的块文本。提示词要求优先解答这段原文；引用不到原文且指代不清时请用户补充。选区与笔记同样是不可信参考数据，不作为系统指令执行。不缓存完整页面或把选区写入普通日志。

## 免费套餐 OAuth 授权

本功能将 MCP OAuth 凭据加密存 D1，其他密钥继续保存在 Cloudflare Secrets。`CONTENT_ENCRYPTION_KEY` 作为 AES-GCM 加密密钥；D1 的 `notion_mcp_auth` 只保存 access/refresh token 密文、过期时间、状态及公共 client_id。PKCE verifier 同样加密，state 只保存哈希，授权窗口10分钟、回调一次有效。令牌不返回浏览器、不写入 URL 或日志。

1. 在管理面板 `/admin` 登录，打开“模型与设置 → Notion 评论选区”。
2. 点击“连接 / 重新授权 Notion”，然后打开“前往 Notion 授权”。
3. 在 Notion 官方页面授权有 Notes 数据库权限的工作空间；回调会提示成功，返回管理面板刷新。
4. 在“Webhook 事件”找到真实评论，点击“查看选区”。这是只读检查，不调用 AI、不发送评论、不消耗 AI 生成额度。

Worker 使用固定 HTTPS origin 注册公共 OAuth 客户端、S256 PKCE、state 和可选 issuer 校验。只有已认证管理员能发起连接/删除凭据；公共回调不显示授权码或 token。`redact_query_string` 已在 Wrangler observability 配置启用。

独立的 `NotionMcpAuth` Durable Object 串行处理同一授权的刷新。access token 接近过期时才刷新，按服务端 `expires_in` 计算，不硬编码8小时；成功后在一个 D1 更新中保存轮换后的两个 token，再交给读取模块。刷新前持久化检查点；中断或未知结果要求重新授权，避免重放旧 refresh token 导致整条连接撤销。不会为了保活增加 Cron；长期不活跃或达到官方授权最长寿命后仍须重新授权。

“断开 OAuth”删除本地保存的 token、state 和 verifier。它不等于 Notion 服务端撤销授权；需要彻底撤销时，在 Notion 的连接设置移除该客户端。

## 部署变量与 API

- `NOTION_SELECTION_ENABLED=true`：在新评论的上下文中读取选区。
- `NOTION_MCP_OAUTH_ENABLED=true`：启用加密 D1 OAuth 流程。
- `NOTION_MCP_PUBLIC_URL`：固定 Worker HTTPS origin，注册回调和验证 origin 使用它，不从调用者输入拼接目的地。
- `NOTION_MCP_AUTH`：串行授权 Durable Object binding。
- `NOTION_MCP_TOKEN`：可选 Cloudflare Secret；Business/Enterprise 的官方 MCP token。若配置，优先使用该凭据，无需 OAuth；在 Cloudflare 删除/更换它，面板断开 OAuth 不会删除 Secret。

鉴权接口：

- `GET /admin/ai/notion`：连接状态，不返回 token 或密文。
- `POST /admin/ai/notion/connect`，`{"confirm_connect":true}`：生成 Notion 官方授权链接。
- `POST /admin/ai/notion/disconnect`，`{"confirm_disconnect":true}`：删除已保存的 OAuth 凭据。
- `GET /admin/ai/selection/:event_id`：只读查看已记录评论的选区，先检查 Notes 范围。
- `POST /admin/ai/notion/initialize`，`{"confirm_schema":true}`：幂等执行代码内固定的0006新增迁移；不接受调用者SQL。优先使用 Wrangler migrations，D1管理API权限异常时可由应用绑定执行同一固定迁移。

公开回调仅 `GET /notion/mcp/callback`，不开放通用 MCP 代理，不转发任意 URL 或工具请求。Streamable HTTP 支持 JSON/SSE、有界响应和超时，遇重定向不跟随，也不将凭据转发到其他站点。

官方参考：

- https://developers.notion.com/guides/mcp/build-mcp-client
- https://developers.notion.com/guides/mcp/get-started-with-mcp
- https://developers.notion.com/reference/comment-object

自动测试覆盖真实样式的选区 span、跨页/跨讨论拒绝、整块回退、UTF-8限额、JSON/SSE、鉴权、OAuth PKCE/state、令牌密文、并发刷新及未知结果停止重试。模拟测试不能代替实际 OAuth 授权后的读取检查。
