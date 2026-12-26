#!/usr/bin/env python3
"""Collect recent items from /opt/reader/docs/sources.json RSS/Atom feeds (stdlib only)."""
from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Optional
from xml.etree import ElementTree as ET

SOURCES_PATH = Path("/opt/reader/docs/sources.json")
VAR_DIR = Path("/opt/reader/var")
UA = "Mozilla/5.0 (compatible; ChaoXiReader/1.1; +https://reader.jintao.co.uk) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

NS = {
    "atom": "http://www.w3.org/2005/Atom",
    "dc": "http://purl.org/dc/elements/1.1/",
    "content": "http://purl.org/rss/1.0/modules/content/",
    "media": "http://search.yahoo.com/mrss/",
}


def _local(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[-1]
    return tag


def _text(el: Optional[ET.Element]) -> str:
    if el is None:
        return ""
    parts = [el.text or ""]
    for child in el:
        parts.append(_text(child))
        parts.append(child.tail or "")
    return re.sub(r"\s+", " ", "".join(parts)).strip()


def _child(el: ET.Element, *names: str) -> Optional[ET.Element]:
    wanted = set(names)
    for child in list(el):
        if _local(child.tag) in wanted:
            return child
    return None


def _children(el: ET.Element, *names: str) -> list[ET.Element]:
    wanted = set(names)
    return [c for c in list(el) if _local(c.tag) in wanted]


def parse_datetime(raw: str) -> Optional[datetime]:
    if not raw:
        return None
    s = raw.strip()
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def fetch_feed(url: str, timeout: int = 25) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, */*"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def extract_link(entry: ET.Element) -> str:
    # RSS <link>text</link>
    link_el = _child(entry, "link")
    if link_el is not None:
        href = (link_el.attrib.get("href") or "").strip()
        if href:
            return href
        t = _text(link_el)
        if t.startswith("http"):
            return t
    # Atom multiple links — prefer rel=alternate
    links = _children(entry, "link")
    alt = None
    for link in links:
        rel = (link.attrib.get("rel") or "alternate").lower()
        href = (link.attrib.get("href") or "").strip()
        if not href:
            continue
        if rel == "alternate":
            return href
        if alt is None:
            alt = href
    if alt:
        return alt
    # guid sometimes is permalink
    guid = _child(entry, "guid", "id")
    if guid is not None:
        t = _text(guid)
        if t.startswith("http"):
            return t
    return ""


def entry_published(entry: ET.Element) -> Optional[datetime]:
    for name in ("published", "updated", "pubDate", "date"):
        el = _child(entry, name)
        if el is not None:
            dt = parse_datetime(_text(el))
            if dt:
                return dt
    # dc:date
    for child in list(entry):
        if _local(child.tag) == "date":
            dt = parse_datetime(_text(child))
            if dt:
                return dt
    return None


def parse_items(xml_bytes: bytes, source: dict[str, Any]) -> list[dict[str, Any]]:
    # Tolerate slight HTML-looking RSS (e.g. hnrss)
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError:
        # strip BOM / try recover by finding first <
        text = xml_bytes.decode("utf-8", errors="replace")
        idx = text.find("<")
        if idx < 0:
            raise
        root = ET.fromstring(text[idx:].encode("utf-8"))

    items: list[dict[str, Any]] = []
    entries = []
    # RSS channel/item
    for el in root.iter():
        if _local(el.tag) in ("item", "entry"):
            entries.append(el)

    for entry in entries:
        title = _text(_child(entry, "title"))
        url = extract_link(entry)
        published = entry_published(entry)
        if not title and not url:
            continue
        items.append(
            {
                "title": title,
                "url": url,
                "published_at": published.isoformat().replace("+00:00", "Z") if published else None,
                "_published_dt": published,
                "source_id": source.get("id"),
                "source_name": source.get("name"),
                "source_kind": source.get("kind", "primary"),
            }
        )
    return items


def main() -> int:
    ap = argparse.ArgumentParser(description="Collect recent RSS/Atom items for 朝夕读报")
    ap.add_argument("--hours", type=float, default=36.0, help="Lookback window in hours (default 36)")
    ap.add_argument("--out", type=str, default="", help="Output JSON path")
    ap.add_argument("--sources", type=str, default=str(SOURCES_PATH))
    ap.add_argument("--include-undated", action="store_true", help="Keep items without parseable dates")
    args = ap.parse_args()

    VAR_DIR.mkdir(parents=True, mode=0o755, exist_ok=True)
    try:
        VAR_DIR.chmod(0o755)
    except Exception:
        pass

    sources_doc = json.loads(Path(args.sources).read_text(encoding="utf-8"))
    feeds = sources_doc.get("feeds") or []
    cutoff = datetime.now(timezone.utc) - timedelta(hours=args.hours)
    generated_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    collected: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    per_source: dict[str, int] = {}

    for source in feeds:
        sid = source.get("id") or source.get("url")
        url = source.get("url")
        if not url:
            continue
        try:
            raw = fetch_feed(url)
            items = parse_items(raw, source)
            kept = 0
            for it in items:
                dt = it.pop("_published_dt", None)
                if dt is None:
                    if args.include_undated:
                        collected.append(it)
                        kept += 1
                    continue
                if dt >= cutoff:
                    collected.append(it)
                    kept += 1
            per_source[str(sid)] = kept
        except Exception as e:
            errors.append({"source_id": str(sid), "url": url, "error": f"{type(e).__name__}: {e}"})
            per_source[str(sid)] = 0

    # Dedupe by URL
    seen = set()
    deduped = []
    for it in collected:
        u = (it.get("url") or "").strip()
        key = u or (it.get("title") or "")
        if not key or key in seen:
            continue
        seen.add(key)
        deduped.append(it)

    deduped.sort(key=lambda x: x.get("published_at") or "", reverse=True)

    shanghai_date = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
    out_path = Path(args.out) if args.out else VAR_DIR / f"candidates-{shanghai_date}.json"

    payload = {
        "generated_at": generated_at,
        "window_hours": args.hours,
        "cutoff_utc": cutoff.isoformat().replace("+00:00", "Z"),
        "item_count": len(deduped),
        "counts_by_source": per_source,
        "errors": errors,
        "items": deduped,
    }
    out_path.parent.mkdir(parents=True, mode=0o755, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Human summary to stderr; JSON path to stdout last line friendly
    print(f"wrote {out_path} items={len(deduped)} sources_ok={sum(1 for v in per_source.values() if v>=0)} errors={len(errors)}", file=sys.stderr)
    for sid, n in sorted(per_source.items(), key=lambda kv: (-kv[1], kv[0])):
        print(f"  {sid}: {n}", file=sys.stderr)
    if errors:
        for err in errors:
            print(f"  ERR {err['source_id']}: {err['error']}", file=sys.stderr)
    print(str(out_path))
    return 0 if not (len(deduped) == 0 and errors) else 1


if __name__ == "__main__":
    raise SystemExit(main())
