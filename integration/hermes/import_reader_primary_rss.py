#!/usr/bin/env python3
"""One-time import of the Reader's 12 pre-existing primary RSS feeds."""
import hashlib
import http.client
import json
import sys
import urllib.parse
from pathlib import Path

sys.path.insert(0, '/root/.local/share/reader-workbench/hermes-unified-20261031')
from client import load_config, WorkbenchClient

EXPECTED = {'openai','hf','google-ai','techcrunch-ai','theverge-ai','mit-tr',
            'arstechnica-tech','deepmind','wired-ai','venturebeat-ai','marktechpost','arxiv-cs-ai'}

def normalized(url):
    parts = urllib.parse.urlsplit(url.strip())
    if parts.scheme not in ('http','https') or not parts.hostname or parts.username or parts.password:
        raise ValueError('invalid feed URL')
    hostname = parts.hostname.lower().encode('idna').decode('ascii')
    port = parts.port
    netloc = hostname + (':' + str(port) if port and (parts.scheme, port) not in (('http',80),('https',443)) else '')
    return urllib.parse.urlunsplit((parts.scheme.lower(), netloc, parts.path or '/', parts.query, parts.fragment))

def main():
    config = json.loads(Path('/opt/reader/docs/sources.json').read_text(encoding='utf-8'))
    feeds = [f for f in config['feeds'] if f.get('id') in EXPECTED and f.get('kind') == 'primary']
    if len(feeds) != 12 or {f['id'] for f in feeds} != EXPECTED:
        raise RuntimeError('primary source list changed; stop for review')
    base, token, timeout = load_config('/root/.config/reader-workbench/production.json')
    if base != 'http://127.0.0.1:5589':
        raise RuntimeError('unexpected workbench address')
    bridge = WorkbenchClient(base, token, timeout)
    existing = set()
    offset = 0
    while True:
        page = bridge.list('sources', limit=200, offset=offset)
        for item in page['items']:
            try:
                existing.add(normalized(item['data']['url']))
            except (KeyError, TypeError, ValueError):
                raise RuntimeError('invalid existing subscription; stop to preserve data')
        next_offset = page['nextOffset']
        if next_offset is None:
            break
        if not isinstance(next_offset, int) or next_offset <= offset:
            raise RuntimeError('incomplete source scan')
        offset = next_offset
    for feed in feeds:
        url = feed['url']
        canonical = normalized(url)
        if canonical in existing:
            print(json.dumps({'id': feed['id'], 'status': 'existing_preserved'}), flush=True)
            continue
        data = {'name': feed['name'], 'url': url, 'readingTopic': 'AI 行业', 'intervalMinutes': 60,
                'enabled': True, 'type': 'rss', 'status': 'pending', 'lastSyncedAt': None, 'lastError': None}
        body = json.dumps({'data': data}, ensure_ascii=False).encode('utf-8')
        key = 'reader-primary-rss-' + hashlib.sha256(canonical.encode()).hexdigest()
        conn = http.client.HTTPConnection('127.0.0.1', 5589, timeout=timeout)
        try:
            conn.request('POST', '/api/workbench/records/sources', body=body, headers={
                'Authorization': 'Bearer '+token, 'Content-Type': 'application/json', 'Idempotency-Key': key})
            response = conn.getresponse()
            result = json.loads(response.read(1000000))
            if response.status not in (200, 201) or not isinstance(result.get('item', {}).get('id'), str):
                raise RuntimeError('source creation failed: HTTP ' + str(response.status))
            existing.add(canonical)
            print(json.dumps({'id': feed['id'], 'status': 'created', 'recordId': result['item']['id']}), flush=True)
        finally:
            conn.close()

if __name__ == '__main__':
    main()
