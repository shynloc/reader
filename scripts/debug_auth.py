#!/usr/bin/env python3
"""Debug: check token and test auth with User-Agent."""
import os, urllib.request, json, sys

token = os.environ.get('ADMIN_TOKEN', '').strip()
if not token:
    sys.exit('Set ADMIN_TOKEN in the environment before running this script.')

base = os.environ.get('APP_URL', 'http://127.0.0.1:5588').rstrip('/')
ua = 'Mozilla/5.0 (compatible; HermesAgent/1.0)'

# Test public endpoint first
try:
    req = urllib.request.Request(f'{base}/api/topics', headers={'User-Agent': ua})
    with urllib.request.urlopen(req, timeout=15) as r:
        data = json.loads(r.read())
        print(f'Public /api/topics OK: {len(data["topics"])} topics')
except Exception as e:
    print(f'Public /api/topics failed: {e}')

# Test admin endpoint
try:
    req = urllib.request.Request(f'{base}/api/admin/topics',
        headers={'User-Agent': ua})
    req.add_unredirected_header('Authorization', f'Bearer {token}')
    with urllib.request.urlopen(req, timeout=15) as r:
        data = json.loads(r.read())
        print(f'Admin /api/admin/topics OK: {type(data).__name__}')
except urllib.error.HTTPError as e:
    print(f'Admin failed: {e.code} {e.reason}')
except Exception as e:
    print(f'Admin failed: {e}')
