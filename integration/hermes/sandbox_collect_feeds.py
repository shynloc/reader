#!/usr/bin/env python3
"""Sandbox-only wrapper for the existing Reader RSS collector.

Install only into the approved isolated rootfs at /opt/reader/scripts; the
original implementation must be mounted read-only at the fixed runtime path.
The host relay, not this wrapper, enforces the approved feed list and public IPs.
"""
from __future__ import annotations
import json
import os
from pathlib import Path
import runpy
import stat
import sys
import urllib.request

CONFIG = '/run/reader/config.json'
ORIGINAL = '/opt/reader-runtime/scripts/collect_feeds.py'
LIMIT = 2_000_000


def gateway_port():
    fd = os.open(CONFIG, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022 or info.st_size > 16000:
            raise ValueError('invalid_sandbox_config')
        raw = os.read(fd, 16001)
        if len(raw) > 16000:
            raise ValueError('invalid_sandbox_config')
        config = json.loads(raw)
        port = config.get('loopbackPort') if isinstance(config, dict) else None
        if not isinstance(port, int) or isinstance(port, bool) or not 1024 <= port <= 65535:
            raise ValueError('invalid_sandbox_config')
        return port
    finally:
        os.close(fd)


def main():
    port = gateway_port()
    original = Path(ORIGINAL)
    info = original.stat(follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022:
        raise ValueError('invalid_original_script')
    namespace = runpy.run_path(str(original), run_name='reader_sandbox_collector')
    main_function = namespace.get('main')
    if not callable(main_function):
        raise ValueError('invalid_original_script')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def fetch_feed(url, timeout=25):
        if not isinstance(url, str) or len(url) > 4000:
            raise ValueError('invalid_feed_url')
        payload = json.dumps({'url': url}, ensure_ascii=True, separators=(',', ':')).encode('ascii')
        request = urllib.request.Request('http://127.0.0.1:' + str(port) + '/__reader/rss', data=payload, method='POST', headers={'Content-Type': 'application/json'})
        with opener.open(request, timeout=min(max(float(timeout), 1), 60)) as response:
            if response.status != 200:
                raise ValueError('feed_unavailable')
            body = response.read(LIMIT + 1)
            if len(body) > LIMIT:
                raise ValueError('feed_too_large')
            return body
    main_function.__globals__['fetch_feed'] = fetch_feed
    return main_function()


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        # No untrusted URL, configuration or credentials on failure.
        sys.exit(1)
