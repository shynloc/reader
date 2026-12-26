#!/usr/bin/env python3
"""Read-only evidence comparison. Never retries writes or removes a barrier."""
from __future__ import annotations
import hashlib
import http.client
import json
import os
from pathlib import Path
import stat
import sys
import urllib.parse
import client as bridge
import fixed_egress_relay as relay


def read_receipt(directory, run_id):
    name = hashlib.sha256(run_id.encode('utf-8')).hexdigest()
    directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        def read(name, limit):
            try:
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory_fd)
            except FileNotFoundError:
                return None
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > limit:
                    raise ValueError('invalid_receipt')
                return os.read(fd, limit + 1)
            finally:
                os.close(fd)
        reserved = read(name + '.reserved', 128)
        raw = read(name + '.json', 16000)
        if reserved is None:
            raise ValueError('reservation_not_found')
        if raw is None:
            return {'version': 1, 'runId': run_id, 'state': 'unknown'}
        value = json.loads(raw)
        if not isinstance(value, dict) or value.get('version') != 1 or value.get('runId') != run_id or value.get('state') not in ('unknown', 'running', 'finished'):
            raise ValueError('invalid_receipt')
        return value
    finally:
        os.close(directory_fd)


def reader_get(config, path, authenticated):
    base = urllib.parse.urlsplit(config['reader_base_url'])
    if base.scheme == 'https':
        connection = http.client.HTTPSConnection(base.hostname, base.port, timeout=config['timeout_seconds'])
    else:
        connection = http.client.HTTPConnection(base.hostname, base.port, timeout=config['timeout_seconds'])
    try:
        headers = {'Accept': 'application/json', 'Accept-Encoding': 'identity'}
        if authenticated:
            headers['Authorization'] = 'Bearer ' + config['_reader_token']
        connection.request('GET', path, headers=headers)
        response = connection.getresponse()
        if response.status != 200 or response.getheader('Content-Encoding', 'identity').lower() not in ('', 'identity'):
            raise ValueError('reader_read_unavailable')
        raw = response.read(2_000_001)
        if len(raw) > 2_000_000:
            raise ValueError('reader_read_too_large')
        return json.loads(raw)
    finally:
        connection.close()


def main():
    parser = bridge.SafeParser(description=__doc__)
    parser.add_argument('--relay-config', required=True)
    parser.add_argument('--workbench-config', required=True)
    parser.add_argument('--run-id', required=True)
    parser.add_argument('--task-id', required=True)
    args = parser.parse_args()
    run_id, task_id = bridge.identifier(args.run_id), bridge.identifier(args.task_id)
    config = relay.load_relay_config(args.relay_config)
    if 'reader_state_dir' not in config:
        raise ValueError('reader_service_disabled')
    receipt = read_receipt(config['reader_state_dir'], run_id)
    base, token, timeout = bridge.load_config(args.workbench_config)
    item = bridge.WorkbenchClient(base, token, timeout).get('tasks', task_id).get('item')
    if not isinstance(item, dict) or item.get('kind') != 'tasks' or item.get('id') != task_id:
        raise ValueError('task_unavailable')
    data = item.get('data')
    if not isinstance(data, dict) or data.get('type') != 'agent-run' or data.get('role') != 'reader-digest':
        raise ValueError('task_mismatch')
    run_id_reader = receipt.get('id')
    checks = {'reservation': True, 'receiptState': receipt['state'], 'taskId': task_id, 'taskRevision': item.get('revision'), 'taskRole': data['role'], 'runLookup': 'not_available', 'reportMentionsReaderRun': False, 'digests': []}
    if isinstance(run_id_reader, int) and not isinstance(run_id_reader, bool) and run_id_reader > 0:
        runs = reader_get(config, '/api/admin/runs', True)
        if not isinstance(runs, dict) or not isinstance(runs.get('runs'), list):
            raise ValueError('invalid_reader_response')
        found = next((run for run in runs['runs'] if isinstance(run, dict) and run.get('id') == run_id_reader), None)
        checks['runLookup'] = 'found' if found else 'not_in_recent_30_inconclusive'
        checks['readerRunId'] = run_id_reader
        if found:
            checks['readerRunStatus'] = found.get('status')
        summary = data.get('outputSummary')
        checks['reportMentionsReaderRun'] = isinstance(summary, str) and ('Reader 实际运行 #' + str(run_id_reader) + '，') in summary
    digests = receipt.get('digests', [])
    if not isinstance(digests, list) or len(digests) > 20:
        raise ValueError('invalid_receipt')
    for entry in digests:
        if not isinstance(entry, dict) or set(entry) != {'digestId', 'topicSlug', 'date'}:
            raise ValueError('invalid_receipt')
        digest_id = bridge.bounded_integer(entry['digestId'], 1, 2147483647, 'invalid_digest')
        date = bridge.business_date(entry['date'])
        slug = entry['topicSlug']
        if not isinstance(slug, str) or len(slug) > 80 or not __import__('re').fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', slug):
            raise ValueError('invalid_receipt')
        path = '/api/digests?' + urllib.parse.urlencode({'topic': slug, 'date': date})
        bundle = reader_get(config, path, False)
        digest = bundle.get('digest') if isinstance(bundle, dict) else None
        checks['digests'].append({'digestId': digest_id, 'topicSlug': slug, 'date': date, 'currentIdMatches': isinstance(digest, dict) and digest.get('id') == digest_id})
    # A match establishes current existence, not immutable content, authorship,
    # or permission to release the supervisor's role-wide barrier.
    checks['automaticRetry'] = False
    checks['barrierReleased'] = False
    checks['interpretation'] = 'current existence only; missing or changed evidence requires manual review'
    print(json.dumps(checks, ensure_ascii=False, separators=(',', ':')))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.stderr.write('reader_reconciliation_unavailable\n')
        sys.exit(1)
