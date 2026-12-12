# Notion 首次验证

1. 在 [Notion 集成设置](https://www.notion.so/profile/integrations) 创建/选择内部集成。开启 **Read content**、**Read comments**；自动回复还需要 Insert comments。
2. 在目标数据库的 Connections 中连接该集成，确保它有权访问目标笔记。
3. 用 `npx wrangler secret put NOTION_TOKEN` 输入集成令牌；或在环境 Secrets 中添加 NOTION_TOKEN 后运行 provisioning 脚本。ChatGPT Notion 连接的 OAuth 身份不能直接透传给 Worker。
4. 运行 `NODE_USE_ENV_PROXY=1 node scripts/admin.mjs open`，得到 10 分钟有效的 **delivery_url**。它包含一次性初始化 nonce（不是 Notion token），用于阻止公众伪造首次验证。
5. 在该集成的 Webhooks 中创建订阅，URL 使用完整 delivery_url；勾选 `comment.created`、`comment.updated`、`page.content_updated`。Notion 投递仅含 verification_token 的验证请求。
6. 运行 `NODE_USE_ENV_PROXY=1 node scripts/admin.mjs status`，应显示 verification_received；此命令不会输出 token。
7. 运行 `NODE_USE_ENV_PROXY=1 node scripts/admin.mjs export-verification`。在本地私有文件 `.secrets/notion-verification-token.txt` 中取得 token，**手动填入 Notion 验证表单**。不要将 token 发到聊天或公开页面。
8. 在 Notion 中验证前后，尽快运行 `NODE_USE_ENV_PROXY=1 node scripts/admin.mjs finalize`。它通过 stdin 把 token 上传为 NOTION_VERIFICATION_TOKEN Secret，关闭初始化并删除 D1 临时密文和导出的 token 文件。上传完成前的正常事件不处理，会返回可重试错误。
9. 初始化后，带原 setup 参数的订阅 URL 继续可用：正常投递必须验签；再次读取初始化 token 返回 410。**Notion 验证后不能修改订阅 URL**，不必去掉原 setup 参数。
10. 在白名单范围内添加真实评论，使用 `admin.mjs events` 检查状态与关联 ID。

初始化默认关闭；只有持 ADMIN_TOKEN 的管理员能开启。无正确 nonce 的验证请求被拒绝；窗口过期拒绝接收/读取。首次验证值 AES-GCM 加密暂存于 D1，最多供该窗口内管理员读取；正式密钥只放在 Secrets。重复验证不能替换已暂存 token。若过期或填错，请先关闭并重新开启；未验证订阅可更新 URL 或重建订阅。

若需要撤销初始化：`node scripts/admin.mjs close`。不要公开 .secrets 目录或把带初始化 nonce 的 URL 转发给无关人员。
