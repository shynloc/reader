# 朝夕读报 · 旧版部署指南

本指南适用于公开仓库中的 Next.js 阅读器。部署后可以管理主题、写入日报、按日期阅读、导出 Markdown 和订阅 RSS。**这份源码不包含新版「Reader 自媒体工作台」。**

[返回项目首页](../README.md) · [Compose 配置](../docker-compose.yml) · [环境变量示例](../.env.example)

## 1. 启动阅读器

准备 Git、Docker、Docker Compose 插件、OpenSSL 和 curl。以下命令在 Linux 或 macOS 终端运行。Docker 需要处于运行状态。

```sh
docker info >/dev/null
docker compose version
git clone https://github.com/shynloc/reader.git
cd reader
```

首次部署时，运行下面的命令生成两个独立的随机值并写入 `.env`。已有配置可以跳过这一步。请妥善保管该文件。

```sh
(
  set -euC
  umask 077
  db_pass=$(openssl rand -hex 32)
  admin_token=$(openssl rand -hex 32)
  {
    printf 'POSTGRES_PASSWORD=%s\nADMIN_TOKEN=%s\n' "$db_pass" "$admin_token"
    sed '/^POSTGRES_PASSWORD=/d; /^ADMIN_TOKEN=/d' .env.example
  } > .env
)
```

Compose 里的 `web` 和 `migrate` 共用本地镜像。需要先用仓库的 [Dockerfile](../Dockerfile) 构建镜像，再启动三个服务。

```sh
docker compose config --quiet
docker build -t reader:latest .
docker compose up -d
docker compose ps -a
```

PostgreSQL 16 就绪后，`migrate` 会创建表并写入「AI 朝闻」「AI 工具」「公司与市场」三个主题。它以 `Exited (0)` 结束后，`web` 才会启动。等 `web` 显示 `healthy`，再检查连接。

```sh
curl -fsS http://127.0.0.1:5588/api/health
```

返回 `{"ok":true}` 就可以打开 [阅读首页](http://127.0.0.1:5588/)。首次启动时只有主题，首页显示「板上还空着」是正常现象。进入 [管理页](http://127.0.0.1:5588/admin)，填入 `.env` 中的 `ADMIN_TOKEN` 值即可管理主题。

## 2. 写入第一份日报

下面的命令在 Web 容器内调用 `POST /api/admin/digests`，直接读取容器的管理令牌。示例使用上海当天日期，若「AI 朝闻」已有当天内容就停止。**试写内容会公开展示。`notify: false` 仅关闭推送。**

```sh
docker compose exec -T web node --input-type=module <<'JS'
const api = 'http://127.0.0.1:3000/api'
async function get(path) {
  const res = await fetch(api + path)
  if (!res.ok) throw new Error(path + ' HTTP ' + res.status)
  return res.json()
}
const { today } = await get('/status')
const { digest } = await get('/digests?topic=ai&date=' + today)
if (digest) throw new Error('当天已有 AI 朝闻，已取消试写。')
const res = await fetch(api + '/admin/digests', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + process.env.ADMIN_TOKEN
  },
  body: JSON.stringify({
    topic_slug: 'ai', digest_date: today, notify: false,
    headline: '我的第一份朝夕读报',
    overview: '今天从一个自托管阅读器开始。',
    items: [{
      title: '朝夕读报的源代码和使用说明',
      summary: '打开项目首页，了解如何设置主题、归档和订阅。',
      item_group: 'quality', kind: 'other',
      source_url: 'https://github.com/shynloc/reader'
    }]
  })
})
if (!res.ok) throw new Error(await res.text())
console.log(await res.json())
JS
```

返回 `ok: true` 和 `item_count: 1` 后，刷新 [AI 朝闻](http://127.0.0.1:5588/?topic=ai)，也可以查看 [历史剪报](http://127.0.0.1:5588/history) 和 [RSS](http://127.0.0.1:5588/rss.xml)。

正式发布时，请按 [日报字段说明](GENERATE.md) 提交完整内容。同一主题、同一日期再次写入会替换整份日报及条目。

## 3. 域名、推送与定时采集

- **端口与域名**　默认只监听宿主机 `127.0.0.1:5588`。修改 `APP_PORT` 后请同步调整本地访问地址。使用公网域名时，将 `APP_URL` 设为完整 HTTPS 地址，末尾不加斜杠。RSS 和通知链接使用此值。旧版 Markdown 的来源链接仍使用原站域名，见 [导出代码](../src/lib/markdown.ts)。
- **HTTPS**。在域名解析到服务器、证书就绪后，参考 [Nginx 示例](../deploy/nginx-reader.conf) 修改域名、证书路径及 `proxy_pass` 端口。示例假定 Nginx 在同一宿主机上运行。启用前请核对 TLS 辅助文件、HTTP/2 语法和 HSTS 子域策略。使用 systemd 时可执行 `sudo nginx -t && sudo systemctl reload nginx`。
- **通知**　RSS 无需配置。可选填 `NOTIFY_WEBHOOK_URL`，或按 [邮件与 Webhook 配置](NOTIFY.md) 设置 `NOTIFY_EMAIL_TO` 和 `SMTP_*`。修改 Web 配置后运行 `docker compose up -d --no-deps --force-recreate web`，再到管理页发送测试推送。
- **定时采集**　Compose 只启动阅读服务及数据库。需要自动生成日报时，在容器外配置 Python 采集脚本、编辑流程和调度器。脚本默认使用 `/opt/reader`，`run_morning.sh` 只收集候选条目。依次参考 [信源](SOURCES.md)、[早班编辑指引](DAILY_TASK_PROMPT.md) 和 [定时任务](SCHEDULER.md)。运行消息和任务元数据会出现在公开状态页，请勿写入密钥或私人信息。

## 4. 备份与升级

在仓库根目录执行。备份文件保存到仓库外，包含日报和访问记录。请另行保管 `.env`。以下命令最后一步检查归档目录能否读取。

```sh
(
  set -eu
  umask 077
  mkdir -p ../reader-backups
  file="../reader-backups/reader-$(date +%Y%m%d-%H%M%S).dump"
  docker compose exec -T postgres pg_dump -U reader -d reader -Fc > "$file"
  docker compose exec -T postgres pg_restore --list < "$file" >/dev/null
  printf '已保存 %s\n' "$file"
)
```

确认备份成功再更新。每次执行 [迁移脚本](../scripts/migrate.mjs) 都会重置三个内置主题的简介、查询提示和排序。自定义过这些字段时，升级后请复核。

```sh
git pull --ff-only
docker build -t reader:latest .
docker compose up -d
docker compose ps -a
```

待服务就绪后重新检查 `/api/health` 和历史剪报。普通停机用 `docker compose stop`。不要在需要保留数据时使用 `docker compose down -v`，它会删除 PostgreSQL 数据卷。

## 5. 常见问题

| 现象 | 排查方法 |
| --- | --- |
| 找不到 `reader:latest` | 在仓库根目录先执行 `docker build -t reader:latest .`。如果自定义了 `APP_IMAGE` 或 `IMAGE_TAG`，构建标签也要一致。 |
| Web 未启动或返回 503 | 查看 `docker compose logs --tail=80 postgres migrate web`。检查数据库就绪状态和迁移退出码。已有数据卷不会随 `.env` 中的密码修改而自动更新数据库密码。 |
| 管理接口返回 401 | 检查管理令牌与 Web 容器当前配置是否一致。更换令牌后重建 Web 容器，并在管理页重新登录。 |
| 远程浏览器访问不了 5588 | `127.0.0.1` 只指向当前机器。先在服务器本机测试健康接口，再检查反向代理的上游地址和端口。 |
| 今天没有新内容 | 打开 [状态页](http://127.0.0.1:5588/status)，逐个检查主题日期和任务日志。确认外部任务完成了日报写入。 |
