# 朝夕读报 · Reader

朝夕读报把每天的新闻整理成一页中文剪报。默认有「AI 朝闻」「AI 工具」「公司与市场」三个主题，读者可以按日期翻阅、收藏条目、导出 Markdown，也可以通过 RSS 订阅。

这是 `/opt/reader` 中的 Next.js 和 PostgreSQL 项目。仓库包含阅读页面、管理 API、数据表迁移和采集脚本。部署后需要自行写入日报或配置定时任务。历史日报、运行数据和生产配置已排除。

## 本地启动

使用 Docker 和 Docker Compose。在仓库根目录执行以下命令。首次启动时将 `.env.example` 复制为 `.env`，分别用 `openssl rand -hex 32` 生成两个不同的随机值，填入 `POSTGRES_PASSWORD` 和 `ADMIN_TOKEN`。

```sh
cp -n .env.example .env
# 填好 .env 后继续
docker build -t reader:latest .
docker compose up -d
docker compose ps
```

Compose 会启动 PostgreSQL 16，执行迁移，再启动 Web 服务。打开 [首页](http://127.0.0.1:5588/)，在 [管理页](http://127.0.0.1:5588/admin) 输入管理令牌即可编辑主题。可通过 [健康检查](http://127.0.0.1:5588/api/health) 确认数据库连接。

## 写入日报

按 [日报格式](docs/GENERATE.md) 准备 `digest.json`。首次试写建议在 JSON 顶层加入 `"notify": false`。在终端中设置 `ADMIN_TOKEN` 环境变量后执行以下命令。

```sh
curl -fsS "${APP_URL:-http://127.0.0.1:5588}/api/admin/digests" \
  -H "Authorization: Bearer ${ADMIN_TOKEN:?请先设置管理令牌}" \
  -H "Content-Type: application/json" \
  --data-binary @digest.json
```

## 采集和部署

- [信源清单](docs/SOURCES.md) 和 [早班编辑指引](docs/DAILY_TASK_PROMPT.md) 介绍 RSS 采集与 MiMo 搜索。采集脚本按 `/opt/reader` 目录编写。
- [调度示例](docs/SCHEDULER.md) 说明如何另行配置每日任务。管理脚本从进程环境读取 `ADMIN_TOKEN` 和 `APP_URL`，默认连接本机。旧版 `post_digest.py` 和 `run_digest_workflow.py` 带有固定的示例日期，使用前请调整。
- [通知配置](docs/NOTIFY.md) 说明 RSS、邮件及 Webhook 的用法。对外部署时将 `APP_URL` 设为自己的 HTTPS 地址，并替换 [Nginx 示例](deploy/nginx-reader.conf) 中的域名及证书路径。
