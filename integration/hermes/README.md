# Hermes 工作台集成

工作台提供 REST 和 MCP 接口。这里的 Python 客户端、工作流提示词和调度器示例适合按需接入。部署 Web 应用时不会自动注册外部任务。

- [调度器配置](SCHEDULED-RUNNER.md)
- [X 账号数据同步](X-PROFILE-SYNC.md)
- [阅读与日报](prompts/reader-digest.md)
- [内容运营](prompts/content-ops.md)
- [X 运营](prompts/x-ops.md)

先在隔离环境中使用专门的工作台身份和最小权限。令牌放在仓库之外，按实际部署调整主机、路径和服务账户。仓库不包含任何运行中的调度状态或认证信息。
