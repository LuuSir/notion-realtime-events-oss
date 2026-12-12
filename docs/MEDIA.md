# 自动配图与 Notion 附件

学习助手可以在一条回复中附一张图片；模型选择是否配图，不会给每条普通回答强行生图。修改后的系统提示词要求输出 `answer`、`summary` 和可空的 `media`。

## 三条路径

- `diagram`：技术原理图优先。模型输出有限的图元和坐标，由 TypeScript 生成 SVG，`@resvg/resvg-wasm` 转成 PNG。支持导线、箭头、电阻、电容、电感、交流源、传输线、框图、文字、接点和地。没有执行模型生成的程序或任意 SVG。当前图内标签使用英文、数字和希腊字母；中文解释和标题保留在评论中。字体 DejaVu Sans 随代码打包，许可见字体资源目录。不会计算电路仿真结果，也不保证模型给出的拓扑正确。
- `search`：现成资料和实物参考图，从 Wikimedia Commons 检索，最多检查5个候选。仅下载批准的 Wikimedia HTTPS 主机，拒绝重定向；保留作者、许可证链接及原始页面链接。支持 CC BY、CC BY-SA、CC0 和 Public domain。不会冒充全网搜索，也不把整篇笔记发给搜索引擎；模型只提交通用主题关键词。
- `generate`：概念插图调用网关 `/images/generations`，默认 `gpt-image-2`、一张1024×1024低质量图片。仅接收有界的 base64 PNG/JPEG/WebP，不下载模型返回的任意URL。电路接线与准确技术图不交给生图模型。

三个分支都通过 Notion File Upload API 上传，再以 `attachments` 和原 `discussion_id` 发送回复。附图不是 Markdown 图片占位符；Notion 会按图片附件显示。

## 配置与费用

| 变量 | 默认/说明 |
|---|---|
| AI_MEDIA_ENABLED | 默认 `false`，开启后允许模型提出配图请求 |
| AI_IMAGE_MODEL | `gpt-image-2` |
| AI_IMAGE_DAILY_LIMIT | `3`；所有生图尝试同时计入现有 AI_DAILY_CALL_LIMIT（当前20） |
| AI_IMAGE_BILLING_MODE | 默认 `metered`，按量生图时须设置单次价格上界 |
| AI_IMAGE_BASE_URL | 生图 HTTPS API 根地址，未指定时优先固定网关，其次兼容网关或 OpenAI |
| AI_IMAGE_SUBSCRIPTION_BASE_URL | 可选，仅用于核实过免额外计费的固定订阅网关 |
| AI_IMAGE_API_KEY | 可选 Secret；地址与现有兼容网关完全相同时复用 AI_API_KEY，换地址必须单独配置 |
| AI_IMAGE_USD_PER_CALL | 按量计费时必须设置审阅过的每次价格上界，且不得超过已有单次、每日及累计美元限制 |

固定订阅费仍在本服务 token 账本之外；切换到按量服务时不能沿用 subscription。搜图和程序绘图不产生模型生成调用，但占用 Worker/D1 与 Notion API 用量；它们仍受笔记评论生成的调用额度约束。免费 Notion 工作区通常每个文件最多5MiB，本服务图片上限设为4MiB。

文字与生图可以独立计费：官方 DeepSeek 文字使用 `metered`，已确认没有额外 token 费用的固定生图网关仍可使用 `subscription`。切勿把此固定地址改为付费上游后继续标记为订阅。跨地址的其他生图服务仍须独立 Secret 和已审阅的费用上界。

## 持久化与失败处理

`0005_media.sql` 新增媒体资产、AES-GCM加密的图片分块及图片预算预留表。每个事件最多一张图片，计划和中间图片均加密，日志只有状态和资源ID。确认回复后立即清除计划及图片分块；其他中间内容在后续媒体任务运行时清理超过7天的记录，不依赖定时轮询。

Durable Object 逐阶段处理：生成/搜索/绘制、创建上传、发送文件、发送评论。图片生成前记录检查点并预留预算；超时或未知结果进入 `needs_review`，不重复生成。已拿到 Notion upload_id 后可查询上传状态，恢复过程中不重发已确认上传的图片。图片评论写入结果不明时不盲目重发，转人工核对。图片失败时保留文字答案，明确标记未附图。

## 管理与真实验收

所有接口继续使用 ADMIN_TOKEN，仅允许管理员访问；不会返回 Secret 或公开图片下载接口：

- `GET /admin/ai/media`：查看开关、提供方及最近媒体状态。
- `POST /admin/ai/media/test`：对现有真实的人类评论事件执行受控媒体测试。接收 `event_id`、`media`、`post_reply`；发布补充评论还需 `allow_reply:true`。会再次校验 Notes 白名单和评论父页面，按事件与媒体类型去重。
- `POST /admin/ai/media/initialize`：请求 `{"confirm_schema":true}`，幂等执行随代码打包的固定新增迁移。不接受调用者提供的SQL。正常优先使用 `wrangler d1 migrations apply`；D1管理API不可用但应用绑定正常时可以用该入口，并同步 d1_migrations 记录。

```sh
# 对真实问题测试程序绘图；默认只生成并上传，不向讨论串发评论。
NODE_USE_ENV_PROXY=1 node scripts/media-admin.mjs EVENT_ID scripts/wilkinson-example.json
# 明确允许在原讨论串补充一张图；同一事件+类型再次执行不重复发布。
NODE_USE_ENV_PROXY=1 node scripts/media-admin.mjs EVENT_ID scripts/wilkinson-example.json --allow-reply
```

当前实现仅增加输出配图。评论中用户上传的图片、PDF与其他文件的识别尚未接入。

官方参考：
- https://developers.notion.com/reference/create-a-comment
- https://developers.notion.com/reference/comment-attachment
- https://developers.notion.com/guides/data-apis/working-with-files-and-media
- https://github.com/thx/resvg-js
- https://www.mediawiki.org/wiki/API:Imageinfo
