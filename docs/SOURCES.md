# 朝夕读报 · 信源白名单（RSS primary）

时区：Asia/Shanghai。更新：2026-09-03。

机器可读清单：`/opt/reader/docs/sources.json`（`collect_feeds.py` 读取）。

## 规则

1. **RSS 白名单是主源**：早班先跑 `collect_feeds.py`，再按主题用 MiMo native `web_search` 补洞。
2. **聚合器只是线索**：HN / 类似聚合页可作为发现入口，**禁止**把聚合页 URL 写成最终 `source_url`；必须落到原文域名。
3. MiMo 搜索结果需按下方 allowlist domains 过滤；落库前用 `curl -I/-L` 校验可访问。
4. 稳定预算：每主题最多 **2** 轮搜索，`max_keyword=2`。

## 已验证可用 Feeds（HTTP 200 + XML，2026-09-03）

| id | name | feed URL |
|----|------|----------|
| openai | OpenAI Blog | https://openai.com/blog/rss.xml |
| hf | Hugging Face Blog | https://huggingface.co/blog/feed.xml |
| google-ai | Google AI Blog | https://blog.google/technology/ai/rss/ |
| techcrunch-ai | TechCrunch AI | https://techcrunch.com/category/artificial-intelligence/feed/ |
| theverge-ai | The Verge AI | https://www.theverge.com/rss/ai-artificial-intelligence/index.xml |
| mit-tr | MIT Technology Review | https://www.technologyreview.com/feed/ |
| arstechnica-tech | Ars Technica Technology Lab | https://feeds.arstechnica.com/arstechnica/technology-lab |
| deepmind | Google DeepMind Blog | https://deepmind.google/blog/rss.xml |
| wired-ai | WIRED AI | https://www.wired.com/feed/tag/ai/latest/rss |
| venturebeat-ai | VentureBeat AI | https://venturebeat.com/category/ai/feed/ |
| marktechpost | MarkTechPost | https://www.marktechpost.com/feed/ |
| arxiv-cs-ai | arXiv cs.AI | https://rss.arxiv.org/rss/cs.AI |

## Aggregator（线索 only）

| id | name | feed URL | note |
|----|------|----------|------|
| hnrss-ai | HN Newest (AI/LLM) | https://hnrss.org/newest?q=AI+OR+LLM | 仅线索；最终 source_url 必须是外链原文 |

## 探测未纳入

- `https://36kr.com/feed` → 200 但是 HTML 挑战页，非 XML
- `https://www.anthropic.com/news/rss.xml` → 404
- `https://blogs.microsoft.com/ai/feed/` → 410

## Allowlist domains（web_search 过滤）

`openai.com`, `huggingface.co`, `blog.google`, `ai.google`, `deepmind.google`, `techcrunch.com`, `theverge.com`, `technologyreview.com`, `arstechnica.com`, `wired.com`, `venturebeat.com`, `marktechpost.com`, `arxiv.org`, `anthropic.com`, `microsoft.com`, `github.com`, `nvidia.com`, `meta.com`, `ai.meta.com`, `reuters.com`, `bloomberg.com`, `nature.com`, `science.org`

完整列表以 `sources.json` → `allowlist_domains` 为准。

## Runtime notes (2026-09-03 smoke)

- `marktechpost` intermittently returned HTTP 403 to urllib collector (curl earlier 200).
- `hnrss-ai` intermittently HTTP 502 — aggregator clue only; safe to skip on failure.
- `venturebeat-ai` returned 0 items in 36h window (feed OK).
