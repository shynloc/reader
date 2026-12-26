#!/usr/bin/env python3
"""Run the digest workflow: start run, post digests, finish run."""
import urllib.request, json, os, sys

token = os.environ.get('ADMIN_TOKEN', '').strip()
if not token:
    sys.exit('Set ADMIN_TOKEN in the environment before running this script.')

base = os.environ.get('APP_URL', 'http://127.0.0.1:5588').rstrip('/') + '/api/admin'

def api_get(path):
    req = urllib.request.Request(f'{base}{path}')
    req.add_unredirected_header('Authorization', f'Bearer {token}')
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())

def api_post(path, data):
    req = urllib.request.Request(f'{base}{path}',
        data=json.dumps(data).encode(),
        headers={'Content-Type': 'application/json'})
    req.add_unredirected_header('Authorization', f'Bearer {token}')
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())

# Test auth first
try:
    topics = api_get('/topics')
    print(f"Auth OK, {len(topics)} topics found" if isinstance(topics, list) else f"Auth OK: {json.dumps(topics)[:200]}")
except Exception as e:
    print(f"Auth failed: {e}")
    sys.exit(1)

# Start run
try:
    run_result = api_post('/runs', {'action': 'start', 'digest_date': '2026-10-13', 'message': 'daily digests - ai/tools/market'})
    print(f"Run started: {json.dumps(run_result)}")
except Exception as e:
    print(f"Start run failed: {e}")
    sys.exit(1)
