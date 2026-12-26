#!/usr/bin/env bash
# Thin morning wrapper for 朝夕读报 — collect feeds, print paths, remind Hermes prompt.
set -euo pipefail
export TZ=Asia/Shanghai
DATE=$(date +%F)
VAR=/opt/reader/var
OUT="$VAR/candidates-$DATE.json"
mkdir -p "$VAR"
chmod 755 "$VAR" || true

echo "[run_morning] TZ=$TZ date=$DATE"
echo "[run_morning] follow /opt/reader/docs/DAILY_TASK_PROMPT.md exactly"
echo "[run_morning] engine=mimo+RSS; forbid x_search; hermes cron is source of truth"

python3 /opt/reader/scripts/collect_feeds.py --hours 36 --out "$OUT"
echo "[run_morning] candidates=$OUT"
echo "[run_morning] next: for each missing topic, at most 2x:"
echo "  python3 /opt/reader/scripts/mimo_web_search.py --query \"...\" --max-keyword 2"
echo "[run_morning] then verify URLs, compose digests per GENERATE.md (notify:false for tests)"
