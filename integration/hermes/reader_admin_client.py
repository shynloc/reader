#!/usr/bin/env python3
"""Send a Reader run or digest JSON document through the sandbox gateway.

Accepts JSON only on stdin; actual Reader credentials are never present here.
This helper does not retry writes: an ambiguous result requires reconciliation.
"""
import http.client
import json
import re
import sys
import urllib.parse
from pathlib import Path

PLACEHOLDER = 'reader-admin-relay-placeholder'
ROUTES = {'run': '/api/admin/runs', 'digest': '/api/admin/digests', 'check-url': '/__reader/check-url', 'page': '/daily', 'rss': '/rss.xml'}


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ROUTES:
        return 1
    config = json.loads(Path('/run/reader/config.json').read_text(encoding='utf-8'))
    if config.get('role') != 'reader-digest':
        return 1
    port = config.get('loopbackPort')
    if isinstance(port, bool) or not isinstance(port, int) or not 1024 <= port <= 65535:
        return 1
    raw = sys.stdin.buffer.read(1_500_001)
    if len(raw) > 1_500_000:
        return 1
    value = json.loads(raw)
    if not isinstance(value, dict):
        return 1
    route = ROUTES[sys.argv[1]]
    if sys.argv[1] == 'page':
        if set(value) != {'topic', 'date'} or not isinstance(value['topic'], str) or len(value['topic']) > 80 or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', value['topic']) or not isinstance(value['date'], str):
            return 1
        import datetime
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', value['date']) or datetime.date.fromisoformat(value['date']).isoformat() != value['date']:
            return 1
        route += '?' + urllib.parse.urlencode({'topic': value['topic'], 'date': value['date']})
    elif sys.argv[1] == 'rss' and value:
        return 1
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=60)
    try:
        public = sys.argv[1] in ('page', 'rss')
        headers = {} if public else {'Content-Type': 'application/json'}
        if sys.argv[1] in ('run', 'digest'):
            headers['Authorization'] = 'Bearer ' + PLACEHOLDER
        conn.request('GET' if public else 'POST', route, body=None if public else raw, headers=headers)
        reply = conn.getresponse()
        data = reply.read(2_000_001)
        if len(data) > 2_000_000 or reply.status < 200 or reply.status >= 300:
            return 1
        if public:
            sys.stdout.buffer.write(data)
        else:
            value = json.loads(data)
            sys.stdout.write(json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n')
        return 0
    finally:
        conn.close()


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
