#!/usr/bin/env python3
"""Post digest to reader API. Uses the configured Reader instance."""
import urllib.request, json, os, sys

token = os.environ.get('ADMIN_TOKEN', '').strip()
if not token:
    sys.exit('Set ADMIN_TOKEN in the environment before running this script.')

base = os.environ.get('APP_URL', 'http://127.0.0.1:5588').rstrip('/') + '/api/admin'
UA = 'Mozilla/5.0 (compatible; HermesAgent/1.0)'

def api_get(path):
    req = urllib.request.Request(f'{base}{path}',
        headers={'User-Agent': UA})
    req.add_unredirected_header('Authorization', f'Bearer {token}')
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read())

def api_post(path, data):
    req = urllib.request.Request(f'{base}{path}',
        data=json.dumps(data).encode(),
        headers={'Content-Type': 'application/json', 'User-Agent': UA})
    req.add_unredirected_header('Authorization', f'Bearer {token}')
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())

action = sys.argv[1]  # start, digest, finish

if action == 'start':
    result = api_post('/runs', {'action': 'start', 'digest_date': '2026-10-13', 'message': 'daily digests - ai/tools/market'})
    print(json.dumps(result))

elif action == 'digest':
    payload_file = sys.argv[2]
    with open(payload_file) as f:
        data = json.load(f)
    result = api_post('/digests', data)
    print(json.dumps(result))

elif action == 'finish':
    run_id = sys.argv[2]
    status = sys.argv[3]
    message = sys.argv[4] if len(sys.argv) > 4 else 'done'
    stats_str = sys.argv[5] if len(sys.argv) > 5 else '{}'
    stats = json.loads(stats_str)
    result = api_post('/runs', {
        'action': 'finish',
        'id': run_id,
        'status': status,
        'digest_date': '2026-10-13',
        'message': message,
        'stats': stats
    })
    print(json.dumps(result))
