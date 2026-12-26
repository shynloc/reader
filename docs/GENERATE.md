> **Generator note (2026-09-03):** 日报生成引擎现为 **Hermes+ mimo**，不再使用 Grok Agent。调度见 `SCHEDULER.md` / Hermes cron；发现路径见 `SOURCES.md` + `scripts/collect_feeds.py` + `scripts/mimo_web_search.py`。以下 API schema 仍有效。

# 日报生成工作流（Hermes / mimo）

时区：`Asia/Shanghai`。目标：每天约 **09:00** 生成「过去约 24 小时」日报。

示例站点：`http://127.0.0.1:5588`（按部署替换为自己的 `APP_URL`）
Admin Token：服务器 `/opt/reader/.env` 中的 `ADMIN_TOKEN`

---

## 每次定时任务标准流程

1. **读配置**
   - `GET http://127.0.0.1:5588/api/topics`（公开，仅 enabled）
   - 或 `GET /api/admin/topics` + Bearer Token（含停用主题，一般只用 enabled）
   - `GET /api/status` 看今日是否已有报、最近失败

2. **开跑日志**
   ```bash
   curl -sS -X POST "${APP_URL:-http://127.0.0.1:5588}/api/admin/runs" \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"action":"start","digest_date":"YYYY-MM-DD","message":"daily digests"}'
   ```
   记下返回的 `run.id`。

3. **对每个 enabled 主题**
   - 用主题的 `query_hints` + 名称，搜索 **过去约 24h** 的 X 与网页新闻
   - 热度 / 质量大约 **各半**，合计约 **20 条**
   - 中文为主，英文可放 `original_excerpt`
   - 去重；每条尽量有 `source_url`
   - `POST /api/admin/digests` 写入（见下方 schema）

4. **收尾日志**
   ```bash
   curl -sS -X POST "${APP_URL:-http://127.0.0.1:5588}/api/admin/runs" \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"action":"finish","id":RUN_ID,"status":"ok","digest_date":"YYYY-MM-DD","message":"done","stats":{"topics":1,"items":20}}'
   ```
   失败时 `status` 用 `failed`，`message` 写原因。

5. **`digest_date`**：取 **Asia/Shanghai 当天** 的 `YYYY-MM-DD`（早晨 9 点跑的是「今天」这份晨报，窗口为过去 24h）。

---

## 写入 API

`POST /api/admin/digests`
Header: `Authorization: Bearer <ADMIN_TOKEN>`

```json
{
  "topic_slug": "ai",
  "digest_date": "2026-07-29",
  "headline": "一句话总题",
  "overview": "今日综述（中文，2～4 段）",
  "status": "ready",
  "meta": { "window": "past_24h", "timezone": "Asia/Shanghai" },
  "items": [
    {
      "kind": "tweet",
      "item_group": "hot",
      "title": "中文短标题",
      "summary": "中文摘要",
      "why_matters": "对自媒体选题的价值",
      "source_url": "https://x.com/...",
      "author": "handle",
      "published_at": "2026-07-28T12:00:00Z",
      "engagement": { "likes": 1200, "reposts": 300, "label": "高互动" },
      "score": 90,
      "original_excerpt": "English or original quote…",
      "sort_order": 0
    }
  ]
}
```

## 编辑标准

- 约 **20 条**：`item_group=hot` 与 `quality` 大约各 10
- 中文为主；英文可放 `original_excerpt`
- 去重合并同一事件；优先可点原文
- kind: `tweet` | `news` | `other`
- 争议/未核实内容在摘要中标明

## 主题（默认三个，均需每日生成）

| slug | 名称 | 侧重 |
|------|------|------|
| `ai` | AI 朝闻 | 综合热点、模型、研究、政策 |
| `tools` | AI 工具 | 产品与开发者工具 |
| `market` | 公司与市场 | 融资、公司、算力、市场 |

- 网页：http://127.0.0.1:5588/admin
- API：`GET/POST/PATCH/DELETE /api/admin/topics`
- 写入时可 `"notify": false` 跳过推送（默认 true）

## 订阅 / 推送

见 `NOTIFY.md`：RSS `/rss.xml`、Webhook、邮件。

## 定时说明

见 [调度示例](SCHEDULER.md)。
