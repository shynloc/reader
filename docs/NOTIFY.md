# 摘要推送配置

## 1. RSS（默认可用，无需密钥）

- 地址：http://127.0.0.1:5588/rss.xml
- 可用 Feedly、Inoreader、邮件 RSS 订阅等订阅

## 2. Webhook（推荐）

在 `/opt/reader/.env` 设置：

```bash
NOTIFY_WEBHOOK_URL=https://your-hook.example/path
```

成报成功后 `POST` JSON：

```json
{
  "text": "纯文本摘要",
  "title": "【朝夕读报】…",
  "link": "http://127.0.0.1:5588/?topic=ai&date=…",
  "topic": "ai",
  "date": "YYYY-MM-DD",
  "headline": "…",
  "item_count": 20,
  "markdown": "…"
}
```

兼容：企业微信机器人、Discord、Slack Incoming Webhook、自建 endpoint。

## 3. 邮件（可选）

配置写在 `/opt/reader/.env`（**不要**提交到公开仓库）。

### QQ 企业邮 / QQ 邮箱示例

| 项 | 值 |
|----|-----|
| 发信 | `smtp.qq.com`，SSL，端口 **465**（`SMTP_SECURE=1`）或 587 |
| 收信 IMAP | `imap.qq.com`，SSL，端口 **993**（读报推送**不需要** IMAP，仅手动收信客户端用） |
| 用户名 | 完整邮箱地址 |
| 密码 | QQ 邮箱「授权码」（不是登录密码） |

```bash
NOTIFY_EMAIL_TO=reader@example.com
SMTP_HOST=smtp.qq.com
SMTP_PORT=465
SMTP_SECURE=1
SMTP_USER=sender@example.com
SMTP_PASSWORD=
SMTP_FROM="朝夕读报 <sender@example.com>"
```

然后：

```bash
cd /opt/reader && docker compose up -d web
```

- 管理页：http://127.0.0.1:5588/admin →「发送测试推送」
- 写入日报默认 `notify: true`；补历史可传 `"notify": false`
- API：`POST /api/admin/notify-test`（Bearer Admin Token）
