# 定时任务示例

Web 服务负责展示、存储和推送日报。每天生成日报需要单独配置调度器。

1. 在 Hermes cron 中新建任务，参考 [早班编辑指引](DAILY_TASK_PROMPT.md)。示例采用上海时区，每天 07:25 运行，表达式为 `25 7 * * *`。
2. 把指引中的本机地址和路径替换成自己的部署地址和目录。通过运行环境提供 `ADMIN_TOKEN` 和所需的搜索服务配置。
3. 使用 `hermes cron list` 和 `hermes cron status` 检查任务。首次测试可在写入日报时传入 `"notify": false`，避免推送。

如需状态页显示任务信息，可复制 `docs/scheduler-meta.example.json` 为 `docs/scheduler-meta.json`，填写创建时间和预计有效天数。状态页公开显示任务标识，请使用公开别名。示例中的时间只用于演示。通过 Docker 部署时，修改配置后重新构建镜像。
