# CLIProxyAPI 与 DeepSeek

自动配图的模型输出协议、Wikimedia检索、SVG/PNG绘图和独立生图配置见 [MEDIA.md](MEDIA.md)。生图与文字模型分别调用，只有需要概念插图时才调用生图接口。

同一 Notion Worker 支持四种选择：OpenAI 官方 Responses+Conversations、CLIProxyAPI/其他兼容接口、DeepSeek 官方 Chat Completions，以及尚未启用的 Codex 占位。

现可在 `/admin` 的“模型与设置”切换，详见 [管理面板](DASHBOARD.md)。控制台设置保存在 D1 并优先于 Wrangler 的非敏感默认值；后续部署不会清除。需要回到配置文件时使用“恢复部署配置”。

使用兼容服务时，将 `AI_BASE_URL` 设为自己的 HTTPS API 根地址。示例域名无法用于实际请求。

## 计费方式

默认使用 metered 模式，按实际费率填写价格上界。官方 OpenAI 和 DeepSeek 使用按量计费。

## CLIProxyAPI

在 Worker Secrets 添加 `AI_API_KEY`。可先读取模型，无需发送笔记或切换当前生产 Provider：

```sh
NODE_USE_ENV_PROXY=1 node scripts/ai-admin.mjs models compatible
```

控制台 Variables 或 wrangler.jsonc vars 配置：

```json
{
  "AI_PROVIDER": "compatible",
  "AI_BASE_URL": "https://gateway.example/v1",
  "AI_API_PROTOCOL": "chat_completions",
  "AI_MODEL": "从模型列表选择精确模型ID",
  "AI_INPUT_USD_PER_MILLION": "按实际计费确认的输入价格上界",
  "AI_OUTPUT_USD_PER_MILLION": "按实际计费确认的输出价格上界",
  "AUTO_REPLY_ENABLED": "false"
}
```

以上是按量计费（AI_BILLING_MODE=metered）的配置。订阅转发且明确不产生额外 token 费用时可使用 AI_BILLING_MODE=subscription，不需要 token 单价。价格值使用正数美元/百万 token；可以是小数。不假定一个未知网关或模型免费，也不会沿用官方 GPT-4.1-mini 的价格冒充其他模型真实价格。通过订阅提供服务时，账本上界仍是本服务的使用控制；订阅费用与上游供应商账户总账单另计。不要为了绕过价格检查填写无依据的低价。

| AI_API_PROTOCOL | 实际路径 | 鉴权 | 默认输出上限字段 |
|---|---|---|---|
| chat_completions | BASE/chat/completions | Authorization: Bearer | max_completion_tokens |
| responses | BASE/responses | Authorization: Bearer | max_output_tokens |
| anthropic_messages | BASE/messages | x-api-key + anthropic-version 2023-06-01 | max_tokens |

Base URL 包含 `/v1`，不要填具体 `/chat/completions` 路径。接口名为 **Anthropic Messages**。

兼容 Chat Completions 默认使用较新 OpenAI 的 `max_completion_tokens`。若网关/模型只支持 `max_tokens`，配置 `AI_CHAT_MAX_TOKENS_FIELD=max_tokens`。兼容网关可以采用 Responses + json_schema，约束 answer/summary 两个字符串；Chat Completions 也支持 json_schema，或使用 json_object。如果后端不支持格式参数，可设 `AI_JSON_MODE=prompt`，仍要求模型按提示输出可验证的 `{answer,summary}` JSON，解析失败不会发出残缺回答。

兼容接口不调用 `/conversations`、`/responses/input_tokens`，也不要求后台生成。每次仅发送当前问题、必要页面摘录、该讨论最近评论和 D1 加密摘要，保留相同讨论的学习进度。`local_...` ID 是本服务的逻辑会话标识，不代表供应商有可恢复 Thread。

API 请求由 Durable Object 的持久任务执行，Webhook 本身仍快速确认。兼容生成使用有界的同步非流式请求（默认最多90秒），超时或5xx结果不明时保留检查点、记入预算并停下人工核对，不盲目重发。代理返回后台 queued/in_progress 时会拒绝该不支持模式，不假定其支持查询任务端点。后续阶段崩溃后，兼容接口没有统一可依赖的 GET 恢复方法；此时转人工检查，避免重复计费。

没有通用官方 token 计数接口时，先验证 UTF-8 字节和消息框架的保守边界，**每次预留整个 AI_MAX_INPUT_TOKENS 输入额度**，再按 usage 结算；usage 缺失就保留全额计费。它不是一个任意模型 tokenizer 的精确计数承诺。Chat 的 prompt/completion usage、Responses 的 input/output usage、Anthropic 的 input/output 加缓存输入均计入账本。

## DeepSeek 官方

DeepSeek 使用自己的 HTTPS API、API Key 和价格边界，不使用网关地址。Secrets 添加 `DEEPSEEK_API_KEY`（不复用网关或 OpenAI 的 Key）。

```json
{
  "AI_PROVIDER": "deepseek",
  "AI_BILLING_MODE": "metered",
  "AI_JSON_MODE": "json_object",
  "AI_MODEL": "deepseek-flash",
  "DEEPSEEK_THINKING": "enabled",
  "DEEPSEEK_REASONING_EFFORT": "high",
  "AI_INPUT_USD_PER_MILLION": "已确认的输入价格上界",
  "AI_OUTPUT_USD_PER_MILLION": "已确认的输出价格上界",
  "AUTO_REPLY_ENABLED": "false"
}
```

固定访问 `https://api.deepseek.com/v1/chat/completions`。按当前官方文档，模型包括 deepseek-flash、deepseek-v4-pro；使用你账户模型列表实际返回的精确 ID，不硬编码旧别名。默认开启思考：`thinking.type=enabled`、`reasoning_effort=high`，分别由 `DEEPSEEK_THINKING` 和 `DEEPSEEK_REASONING_EFFORT` 配置。可将前者设为 `disabled` 关闭思考，开启时强度可选 `low`、`high`、`max`。这些参数仅用于 DeepSeek 官方 Provider，不影响当前网关模型。最大生成 token 数始终显式设置；思考同样消耗输出额度并可能增加响应时间，仍受90秒请求超时及费用上限约束。只使用最终回答，不保存或回传 `reasoning_content`。未配置本服务时不会擅自改用其他模型。

后台新增的 `DEEPSEEK_API_KEY` 保存在 Cloudflare Secrets，不能放入 `wrangler.jsonc` 的 `vars`。普通部署保留现有 Secret。添加 Key 本身不会切换 Provider；启用 DeepSeek 时仍需配置按量计费价格并完成两轮真实讨论验收。DeepSeek 的思考开关及有效强度纳入验收配置哈希，修改后需重新验收。

仅从网关调用 DeepSeek 模型时仍选择 compatible，并使用网关列出的模型名，不需要 DeepSeek 官方 Key。

CLIProxyAPI 支持把 DeepSeek 作为 OpenAI 兼容上游：上游地址 `https://api.deepseek.com/v1`，在网关服务器配置 DeepSeek Key 和模型映射。Worker 此时使用网关自己的 `AI_API_KEY`；两层 Key 不可混用。具体 YAML 层级随 CLIProxyAPI 版本变化，参照对应版本的 [官方配置示例](https://github.com/router-for-me/CLIProxyAPI/blob/main/config.example.yaml) 中 `openai-compatibility`，新版示例位于 `api-keys.openai-compatibility`，更早版本可用顶层同名配置。DeepSeek 的按量费用不会因为经订阅网关转发而消失，Worker 应设 `AI_BILLING_MODE=metered` 并配置价格上界。

## 开启与切换

1. 选择目标模型，确认协议、价格边界及 Secret。
2. 保持 AUTO_REPLY_ENABLED=false，先对真实 Notion 问题运行单次 test，并在同一 discussion 追问完成第二轮。
3. 检查原串回复、上下文正确和无机器人循环，再 approve 当前配置；部署开关和 D1 模式开关都允许后才自动回复。

验收证据绑定 Provider、API 地址、协议、模型、JSON/输出限制及价格配置的哈希。换地址/协议/模型后必须重新验收。处理中的任务固定其原后端；配置改变时暂停，防止拿旧 Response ID 去新服务恢复或把旧答案混入新任务。预算预留保存当时的单价，修改价格不会重算之前的费用。

读取模型列表可以验证地址与鉴权，仍需单独验证真实的生成与回复流程。

官方依据：

- https://api-docs.deepseek.com/api/create-chat-completion
- https://api-docs.deepseek.com/guides/thinking_mode
- https://api-docs.deepseek.com/guides/json_mode
- https://platform.openai.com/docs/api-reference/chat/create
- https://platform.claude.com/docs/en/api/messages/create

## 受控排错

`GET /admin/ai/replies/:event_id` 从 Notion 官方 API 重新读取原评论与回复，确认同一讨论及机器人作者；不保存页面全文。`GET /admin/ai/diagnostics/:event_id` 仅管理员可解密查看失败生成的最多16KiB输出片段。片段不进入日志；成功回复后清除，同样在后续生成时清除超过7天的密文。

确认已经结束但格式错误/被截断的 test 生成，可显式调用 `/admin/ai/jobs/:id/regenerate`，请求 `{allow_regeneration:true}`。新调用仍受每日额度约束，旧 response_id 保留审计。未知创建结果、可能已发出的回复、生产自动任务不允许走此入口。
