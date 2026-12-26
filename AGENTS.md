# Reader · 自媒体工作台

## Unified workbench implementation

- Use isolated development data. Keep private exports, credentials and production snapshots out of Git.
- Preserve existing public digests, topic/date links and RSS; private workspace data is database-backed and authenticated.
- Preserve the approved elegant light/dark themes and Klein-blue/orange/red/black/white live particle appearance. All appearances show identical real records.
- Never fabricate operational data, AI responses or platform success. Use real legacy seeds with provenance and dates; unavailable connections must report the actual missing configuration.
- Never execute public publishing during development tests. Mock connectors only in isolated tests; release and real content verification are separate actions.
- Private media belongs in the persistent var/media volume, not the public static file station.

- Follow `/opt/reader/docs/DAILY_TASK_PROMPT.md` exactly for morning digests.
- Engine: mimo + RSS + MiMo native web_search scripts only.
- Toolsets intended: terminal, file. **Forbidden: x_search** (do not call hermes x_search / Grok search).
- Do not use hermes Brave `web_search` as primary discovery; use:
  - `python3 /opt/reader/scripts/collect_feeds.py`
  - `python3 /opt/reader/scripts/mimo_web_search.py --query "..." --max-keyword 2`
- Never print or embed ADMIN_TOKEN, API keys, SMTP passwords, or `.env` contents.
- Final edit model preference: `mimo-v2.6-pro`. Discovery model via script: `mimo-v2.6-flash`.
- Hermes cron is the scheduler source of truth (not Grok).
