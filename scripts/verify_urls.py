#!/usr/bin/env python3
"""Verify candidate URLs with curl -I -L; print code per URL.

Usage: python3 verify_urls.py <urls.tsv> <out.tsv>
Input TSV columns: topic, group, url
Output TSV columns: code, topic, group, url_effective
"""
import subprocess
import sys


def check(url: str) -> tuple[str, str]:
    try:
        p = subprocess.run(
            ["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code} %{url_effective}",
             "-I", "-L", "--max-time", "15", url],
            capture_output=True, text=True, timeout=30,
        )
        out = (p.stdout or "").strip()
        if not out:
            return ("ERR", url)
        code, _, eff = out.partition(" ")
        return (code, eff or url)
    except Exception as e:  # noqa: BLE001
        return ("ERR", f"{url} ({e})")


def main() -> None:
    src, dst = sys.argv[1], sys.argv[2]
    rows = [line.rstrip("\n").split("\t") for line in open(src) if line.strip()]
    results = []
    for topic, group, url in rows:
        code, eff = check(url)
        print(f"{code}\t{topic}\t{group}\t{eff}")
        results.append(f"{code}\t{topic}\t{group}\t{eff}")
    with open(dst, "w") as f:
        f.write("\n".join(results) + "\n")


if __name__ == "__main__":
    main()
