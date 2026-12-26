#!/usr/bin/env python3
"""Optional RSS wrapper; Hermes still owns generation and the actual cron."""
import argparse
import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request


def read_plan(base_url, date):
    endpoint = urllib.parse.urlsplit(base_url)
    if endpoint.scheme not in ("https", "http") or not endpoint.hostname or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment:
        raise ValueError("invalid Reader base URL")
    url = base_url.rstrip("/") + "/api/topics?" + urllib.parse.urlencode({"collectionDue": "1", "date": date})
    with urllib.request.urlopen(url, timeout=20) as response:
        raw = response.read(2_000_001)
    if len(raw) > 2_000_000:
        raise ValueError("collection plan exceeds the size limit")
    plan = json.loads(raw)
    if not isinstance(plan, dict) or plan.get("date") != date or plan.get("timezone") != "Asia/Shanghai" or plan.get("force") is not False:
        raise ValueError("collection plan has an unexpected date/timezone/force")
    topics = plan.get("topics")
    if not isinstance(topics, list) or len(topics) > 1000:
        raise ValueError("collection plan topics are invalid")
    seen = set()
    for topic in topics:
        if not isinstance(topic, dict) or topic.get("eligible") is not True or topic.get("date") != date or topic.get("enabled") is not True or topic.get("forced") is not False:
            raise ValueError("collection plan contains an ineligible topic")
        slug, interval = topic.get("slug"), topic.get("collection_interval_days")
        if not isinstance(slug, str) or len(slug) > 80 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug) or slug in seen:
            raise ValueError("collection plan has an invalid or duplicate topic")
        if not isinstance(topic.get("query_hints"), str) or isinstance(interval, bool) or not isinstance(interval, int) or not 1 <= interval <= 365:
            raise ValueError("collection plan has invalid topic configuration")
        seen.add(slug)
    return plan


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default="/opt/reader")
    parser.add_argument("--base-url", default=os.environ.get("READER_BASE_URL", "http://127.0.0.1:5588"))
    parser.add_argument("--date", default=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).date().isoformat())
    args = parser.parse_args()
    try:
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", args.date) or datetime.date.fromisoformat(args.date).isoformat() != args.date:
            raise ValueError("invalid Shanghai business date")
        plan = read_plan(args.base_url, args.date)
    except urllib.error.HTTPError as error:
        print("[run_morning] blocked: collection plan HTTP " + str(error.code), file=sys.stderr)
        return 1
    except (ValueError, OSError) as error:
        # Do not echo upstream response bodies or URL credentials.
        print("[run_morning] blocked: collection plan unavailable or invalid (" + type(error).__name__ + ")", file=sys.stderr)
        return 1
    folder = Path(args.root) / "var"
    folder.mkdir(mode=0o755, parents=True, exist_ok=True)
    plan_path = folder / ("collection-plan-" + args.date + ".json")
    temporary = plan_path.with_name(plan_path.name + "." + str(os.getpid()) + ".tmp")
    temporary.write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, plan_path)
    print("[run_morning] Shanghai date=" + args.date + " due_topics=" + str(len(plan["topics"])) + " plan=" + str(plan_path), flush=True)
    if not plan["topics"]:
        print("[run_morning] no eligible topics; RSS/MiMo skipped")
        return 0
    output = folder / ("candidates-" + args.date + ".json")
    result = subprocess.run([sys.executable, str(Path(args.root) / "scripts" / "collect_feeds.py"), "--hours", "36", "--out", str(output)], check=False)
    if result.returncode:
        print("[run_morning] blocked: RSS collector failed", file=sys.stderr)
        return result.returncode
    print("[run_morning] candidates=" + str(output))
    print("[run_morning] follow docs/DAILY_TASK_PROMPT.md: use only eligible topics and actual query_hints; recheck the same plan before writing")
    print("[run_morning] engine=mimo+RSS; forbid x_search; Hermes cron remains the scheduler")
    return 0


if __name__ == "__main__":
    sys.exit(main())
