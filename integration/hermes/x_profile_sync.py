#!/usr/bin/env python3
"""Collect one verified X profile observation per account-local day.

Uses the existing local X MCP container's fixed get_me function only, and the
restricted Hermes workbench identity. No X credential or raw profile is logged.
"""
from __future__ import annotations
import argparse
import datetime as dt
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import uuid
from zoneinfo import ZoneInfo

_client_spec = importlib.util.spec_from_file_location('reader_workbench_hermes_client', Path(__file__).with_name('client.py'))
if _client_spec is None or _client_spec.loader is None:
    raise RuntimeError('hermes client unavailable')
client = importlib.util.module_from_spec(_client_spec)
_client_spec.loader.exec_module(client)

MAX_SAFE = 9007199254740991
IDENTITY = re.compile(r'^ID: @([A-Za-z0-9_]{1,50}) \((\d{1,30})\)\nName: ')
COUNTS = re.compile(r'\nFollowers: (0|[1-9]\d*|\?|None)  Following: (0|[1-9]\d*|\?|None)  Posts: (0|[1-9]\d*|\?|None)(?:\nlimits: [^\r\n]*)?\s*$')


class SyncError(Exception):
    pass


def parse_profile(raw):
    if not isinstance(raw, str) or len(raw) > 20000:
        raise SyncError('invalid_profile')
    raw = raw.replace('\r\n', '\n')
    identity, counters = IDENTITY.match(raw), COUNTS.search(raw)
    if not identity or not counters or '\nBio: ' not in raw[identity.end():counters.start()]:
        raise SyncError('invalid_profile')
    values = {}
    for key, value in zip(('followers', 'following', 'posts'), counters.groups()):
        if value in ('?', 'None'):
            continue
        number = int(value)
        if number > MAX_SAFE:
            raise SyncError('counter_out_of_range')
        values[key] = number
    if not values:
        raise SyncError('no_counters')
    return {'username': identity.group(1), 'id': identity.group(2), 'values': values}


def read_profile():
    # Hard-coded command: no configurable container, code, tool, URL or args.
    command = ['/usr/bin/docker', 'exec', 'x_mcp', 'python3', '-c',
               'import asyncio,server; print(asyncio.run(server.get_me()))']
    try:
        p = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=45, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise SyncError('x_read_failed') from None
    if p.returncode or len(p.stdout) > 40000:
        raise SyncError('x_read_failed')
    try:
        return parse_profile(p.stdout.decode('utf-8'))
    except UnicodeError:
        raise SyncError('invalid_profile') from None


def account_matches(row, profile):
    if not isinstance(row, dict) or not isinstance(row.get('data'), dict):
        return False
    data = row['data']
    if data.get('enabled') is False or str(data.get('platform', '')).lower() not in ('x', 'twitter'):
        return False
    handle = str(data.get('handle') or data.get('username') or '').strip().lstrip('@').lower()
    external = str(data.get('externalId') or '').strip()
    # Legacy import puts its own workbench record ID in externalId; it is not
    # an X user ID. Never discard any other externalId mismatch.
    if data.get('origin') == 'legacy-studio' and external == row.get('id') and external.startswith('legacy-studio-account-'):
        external = ''
    return bool(handle or external) and (not handle or handle == profile['username'].lower()) and (not external or external == profile['id'])


def find_account(bridge, profile):
    matches, offset = [], 0
    for _ in range(20):
        page = bridge.list('accounts', limit=500, offset=offset)
        rows = page.get('items')
        if not isinstance(rows, list):
            raise SyncError('invalid_accounts')
        matches.extend(row for row in rows if account_matches(row, profile))
        nxt = page.get('nextOffset')
        if nxt is None:
            break
        if not isinstance(nxt, int) or nxt <= offset:
            raise SyncError('invalid_accounts')
        offset = nxt
    else:
        raise SyncError('accounts_incomplete')
    if len(matches) != 1:
        raise SyncError('account_missing_or_ambiguous')
    row = matches[0]
    if not isinstance(row.get('revision'), int) or row['revision'] < 1:
        raise SyncError('invalid_account_revision')
    try:
        ZoneInfo(str(row['data'].get('timezone') or ''))
    except Exception:
        raise SyncError('invalid_account_timezone') from None
    return row


def private_dir(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise SyncError('unsafe_state_directory')


def load_state(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077 or info.st_size > 100000:
            raise SyncError('unsafe_state_file')
        with os.fdopen(fd, 'rb', closefd=False) as f:
            value = json.load(f)
        if not isinstance(value, dict) or value.get('format') != 'reader-x-profile-sync/1' or value.get('phase') not in ('create', 'attest', 'done'):
            raise SyncError('invalid_state')
        return value
    except (ValueError, UnicodeError):
        raise SyncError('invalid_state') from None
    finally:
        os.close(fd)


def save_state(directory, value):
    private_dir(directory)
    temp = directory / ('.pending-' + uuid.uuid4().hex)
    raw = json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')
    if len(raw) > 100000:
        raise SyncError('invalid_state')
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        with os.fdopen(fd, 'wb', closefd=False) as f:
            f.write(raw); f.flush(); os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(temp, directory / 'state.json')
    dfd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def profile_payload(account, profile, now):
    tz = str(account['data']['timezone'])
    date = now.astimezone(ZoneInfo(tz)).date().isoformat()
    observed = now.astimezone(dt.timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')
    values = profile['values']
    return {'accountId': account['id'], 'platform': 'x', 'asOf': date, 'observedAt': observed,
            'timezone': tz, 'scope': 'account-profile', 'period': '账号资料观测时点',
            'source': 'X MCP get_me · 账号资料', 'origin': 'platform-read', 'values': values,
            'metricPrecision': {key: 'exact' for key in values},
            'metricLevels': {key: 'account' for key in values},
            'rawSource': {'type': 'x-mcp-get-me', 'identity': {'id': profile['id'], 'username': profile['username']},
                          'observedAt': observed, 'fields': list(values)},
            'precisionNote': '仅来源接口实际提供的非负整数；日期是账号时区的观测日。'}


def sync(bridge, directory, profile_reader=read_profile, now=None):
    private_dir(directory)
    state = load_state(directory / 'state.json')
    now = now or dt.datetime.now(dt.timezone.utc)
    if state and state['phase'] != 'done':
        account = bridge.get('accounts', state['accountId']).get('item')
        if not account_matches(account, state['profile']) or account.get('revision') != state['accountRevision'] or account['data'].get('timezone') != state['timezone']:
            raise SyncError('account_changed_pending')
    else:
        profile = profile_reader()
        account = find_account(bridge, profile)
        payload = profile_payload(account, profile, now)
        if state and state.get('date') == payload['asOf'] and state.get('accountId') == account['id']:
            return {'ok': True, 'status': 'already_observed'}
        suffix = hashlib.sha256(account['id'].encode()).hexdigest()[:16]
        key = 'hermes-x-profile:' + suffix + ':' + payload['asOf']
        state = {'format': 'reader-x-profile-sync/1', 'phase': 'create', 'date': payload['asOf'],
                 'accountId': account['id'], 'accountRevision': account['revision'], 'timezone': account['data']['timezone'],
                 'profile': {'id': profile['id'], 'username': profile['username']}, 'payload': payload, 'key': key}
        save_state(directory, state)
    if state['phase'] == 'create':
        item = bridge.create('metrics', state['payload'], state['key']).get('item')
        if not isinstance(item, dict) or not isinstance(item.get('id'), str) or not isinstance(item.get('revision'), int):
            raise SyncError('invalid_create_receipt')
        state['phase'] = 'attest'
        state['recordId'], state['recordRevision'] = item['id'], item['revision']
        save_state(directory, state)
    if state['phase'] == 'attest':
        values = {key: str(value) for key, value in state['payload']['values'].items()}
        payload = {'id': state['recordId'], 'revision': state['recordRevision'],
                   'expectedAccountRevision': state['accountRevision'],
                   'reason': '自动读取已核对账号身份，逐项核对接口整数的无损输入。',
                   'data': {'accountId': state['accountId'], 'values': values}, 'numericInputs': values}
        result = bridge.attest_metric(payload, state['key'] + ':attest')
        if not isinstance(result.get('item'), dict) or result['item'].get('id') != state['recordId']:
            raise SyncError('invalid_attest_receipt')
        state['phase'] = 'done'
        save_state(directory, state)
    return {'ok': True, 'status': 'saved'}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    parser.add_argument('--state-dir', required=True)
    args = parser.parse_args()
    directory = Path(args.state_dir)
    private_dir(directory)
    import fcntl
    lock = os.open(directory / '.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise SyncError('unsafe_lock')
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SyncError('already_running') from None
        base, token, timeout = client.load_config(args.config)
        result = sync(client.WorkbenchClient(base, token, timeout), directory)
        print(json.dumps(result, separators=(',', ':')))
    finally:
        os.close(lock)


if __name__ == '__main__':
    try:
        main()
    except (SyncError, client.BridgeError) as error:
        code = str(error) if isinstance(error, SyncError) else error.code
        print(json.dumps({'ok': False, 'code': code}, separators=(',', ':')), file=sys.stderr)
        sys.exit(1)
    except Exception:
        print('{"ok":false,"code":"sync_failed"}', file=sys.stderr)
        sys.exit(1)
