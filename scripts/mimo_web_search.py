#!/usr/bin/env python3
"""MiMo native web_search helper. Prints ONLY JSON to stdout. Never prints secrets."""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

ENV_PATH = Path.home() / ".hermes" / ".env"
DEFAULT_MODEL = "mimo-v2.6-flash"
DEFAULT_LIMIT = 8


def load_env(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.is_file():
        return out
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        k = k.strip()
        v = v.strip().strip("'").strip('"')
        out[k] = v
    return out


def fail(msg: str, code: int = 1) -> int:
    print(json.dumps({"ok": False, "error": msg, "citations": [], "usage": {}}, ensure_ascii=False))
    return code


def extract_citations(message: dict[str, Any]) -> list[dict[str, Any]]:
    citations = []
    anns = message.get("annotations") or []
    for ann in anns:
        if not isinstance(ann, dict):
            continue
        # Support both flat url_citation and nested shapes
        if ann.get("type") == "url_citation" or "url" in ann:
            citations.append(
                {
                    "url": ann.get("url") or "",
                    "title": ann.get("title") or "",
                    "summary": ann.get("summary") or "",
                    "site_name": ann.get("site_name") or "",
                    "publish_time": ann.get("publish_time") or "",
                }
            )
            continue
        uc = ann.get("url_citation")
        if isinstance(uc, dict):
            citations.append(
                {
                    "url": uc.get("url") or "",
                    "title": uc.get("title") or "",
                    "summary": uc.get("summary") or "",
                    "site_name": uc.get("site_name") or "",
                    "publish_time": uc.get("publish_time") or "",
                }
            )
    # Dedupe by url
    seen = set()
    uniq = []
    for c in citations:
        u = c.get("url") or ""
        if not u or u in seen:
            continue
        seen.add(u)
        uniq.append(c)
    return uniq


def main() -> int:
    ap = argparse.ArgumentParser(description="MiMo native web_search via token-plan chat/completions")
    ap.add_argument("--query", required=True, help="Search / user query")
    ap.add_argument("--max-keyword", type=int, default=2)
    ap.add_argument("--limit", type=int, default=DEFAULT_LIMIT)
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--timeout", type=int, default=120)
    args = ap.parse_args()

    env = load_env(ENV_PATH)
    # Prefer process env if already set, else file
    api_key = os.environ.get("XIAOMI_API_KEY") or env.get("XIAOMI_API_KEY") or ""
    base_url = os.environ.get("XIAOMI_BASE_URL") or env.get("XIAOMI_BASE_URL") or ""
    if not api_key or not base_url:
        return fail("missing XIAOMI_API_KEY or XIAOMI_BASE_URL")

    base = base_url.rstrip("/")
    endpoint = base + "/chat/completions"

    body = {
        "model": args.model,
        "messages": [
            {
                "role": "system",
                "content": (
                    "You are a news research assistant. Use web search. "
                    "Return a concise bullet list of the most relevant recent results "
                    "with titles and URLs. Prefer primary publisher pages."
                ),
            },
            {"role": "user", "content": args.query},
        ],
        "max_completion_tokens": 1024,
        "temperature": 0.2,
        "stream": False,
        "thinking": {"type": "disabled"},
        "tools": [
            {
                "type": "web_search",
                "max_keyword": max(1, int(args.max_keyword)),
                "force_search": True,
                "limit": max(1, int(args.limit)),
            }
        ],
        "tool_choice": "auto",
    }

    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        endpoint,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
            "api-key": api_key,
        },
    )

    try:
        with urllib.request.urlopen(req, timeout=args.timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")[:800]
        # Never include headers (may echo auth)
        return fail(f"HTTP {e.code}: {err_body}")
    except Exception as e:
        return fail(f"{type(e).__name__}: {e}")

    try:
        payload = json.loads(raw.decode("utf-8"))
    except Exception as e:
        return fail(f"invalid JSON response: {e}")

    if isinstance(payload, dict) and payload.get("error"):
        err = payload["error"]
        if isinstance(err, dict):
            return fail(err.get("message") or json.dumps(err, ensure_ascii=False)[:500])
        return fail(str(err)[:500])

    choices = payload.get("choices") or []
    if not choices:
        return fail("empty choices in response")

    message = (choices[0].get("message") or {}) if isinstance(choices[0], dict) else {}
    citations = extract_citations(message if isinstance(message, dict) else {})
    usage_raw = payload.get("usage") or {}
    wsu = usage_raw.get("web_search_usage") or {}
    usage = {
        "web_search_usage": wsu,
        "prompt_tokens": usage_raw.get("prompt_tokens"),
        "completion_tokens": usage_raw.get("completion_tokens"),
        "total_tokens": usage_raw.get("total_tokens"),
    }

    out = {
        "ok": True,
        "model": payload.get("model") or args.model,
        "query": args.query,
        "citations": citations,
        "usage": usage,
        "content_preview": (message.get("content") or "")[:500] if isinstance(message, dict) else "",
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
