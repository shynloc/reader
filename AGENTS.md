# 朝夕读报 · Agent constraints

- Follow `/opt/reader/docs/DAILY_TASK_PROMPT.md` exactly for morning digests.
- Engine: mimo + RSS + MiMo native web_search scripts only.
- Toolsets intended: terminal, file. **Forbidden: x_search** (do not call hermes x_search / Grok search).
- Do not use hermes Brave `web_search` as primary discovery; use:
  - `python3 /opt/reader/scripts/collect_feeds.py`
  - `python3 /opt/reader/scripts/mimo_web_search.py --query "..." --max-keyword 2`
- Never print or embed ADMIN_TOKEN, API keys, SMTP passwords, or `.env` contents.
- Final edit model preference: `mimo-v2.6-pro`. Discovery model via script: `mimo-v2.6-flash`.
- Hermes cron is the scheduler source of truth (not Grok).
