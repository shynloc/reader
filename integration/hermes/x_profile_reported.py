#!/usr/bin/env python3
"""Run the fixed X profile sync and report only this operation to x-ops."""
from __future__ import annotations

import datetime as dt
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import uuid

ROOT = Path('/root/.local/share/reader-workbench/x-profile-sync')
CONFIG = '/root/.config/reader-workbench/production.json'
PROFILE_STATE = '/root/.config/reader-workbench/x-profile-state'
REPORT_STATE = Path('/root/.config/reader-workbench/x-profile-report-state')


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError('module_unavailable')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def timestamp():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def read_pending(directory):
    try:
        fd = os.open(directory / 'pending.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077 or info.st_size > 16384:
            raise RuntimeError('unsafe_report_state')
        with os.fdopen(fd, 'r', encoding='utf-8', closefd=False) as stream:
            pending = json.load(stream)
        if not isinstance(pending, dict) or set(pending) != {'key', 'data'} or not isinstance(pending['key'], str) or not isinstance(pending['data'], dict):
            raise RuntimeError('invalid_report_state')
        return pending
    finally:
        os.close(fd)


def save_pending(directory, value):
    tmp = directory / ('.pending-' + uuid.uuid4().hex)
    raw = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
    if len(raw) > 16384:
        raise RuntimeError('invalid_report_state')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        with os.fdopen(fd, 'wb', closefd=False) as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, directory / 'pending.json')
    flush_dir(directory)


def flush_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def flush_pending(bridge, directory):
    pending = read_pending(directory)
    if pending is None:
        return
    result = bridge.report('x-ops', pending['data'], key=pending['key'])
    if not isinstance(result.get('item'), dict) or not isinstance(result['item'].get('id'), str):
        raise RuntimeError('invalid_report_receipt')
    os.unlink(directory / 'pending.json')
    flush_dir(directory)


def run_sync():
    command = ['/usr/bin/python3', '-I', str(ROOT / 'x_profile_sync.py'), '--config', CONFIG, '--state-dir', PROFILE_STATE]
    try:
        result = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=240, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return 'failed', 'sync_unavailable'
    if len(result.stdout) > 1000 or len(result.stderr) > 1000:
        return 'failed', 'invalid_sync_response'
    try:
        output = json.loads((result.stdout if result.returncode == 0 else result.stderr).decode('utf-8'))
    except (UnicodeError, ValueError):
        return 'failed', 'invalid_sync_response'
    if result.returncode == 0 and output == {'ok': True, 'status': 'saved'}:
        return 'ok', 'saved'
    if result.returncode == 0 and output == {'ok': True, 'status': 'already_observed'}:
        return 'no_new_content', 'already_observed'
    code = output.get('code') if isinstance(output, dict) else None
    return 'failed', code if isinstance(code, str) and re.fullmatch(r'[a-z_]{1,64}', code) else 'sync_failed'


def report_data(status, code, started, finished):
    descriptions = {'saved': '已保存本次 X 账号资料快照。', 'already_observed': '今天已保存账号资料快照，本次没有新增。'}
    message = descriptions.get(code, 'X 账号资料采集未完成，错误代码：' + code + '。')
    return {'title': 'X 账号资料自动同步', 'role': 'x-ops', 'type': 'agent-run', 'status': status,
            'captureMode': 'live', 'observedAt': finished, 'startedAt': started, 'finishedAt': finished,
            'lastAttemptAt': started, **({'lastSuccessAt': finished} if status != 'failed' else {}),
            'trigger': 'Hermes 每日定时', 'message': message, 'outputSummary': message,
            'range': '仅 X 账号资料的粉丝、关注和累计帖数，不含单帖指标。', 'maxAgeSeconds': 86400}


def run(bridge, directory, runner=run_sync):
    flush_pending(bridge, directory)
    started = timestamp()
    status, code = runner()
    finished = timestamp()
    pending = {'key': 'x-profile-run:' + uuid.uuid4().hex, 'data': report_data(status, code, started, finished)}
    save_pending(directory, pending)
    flush_pending(bridge, directory)
    return status, code


def main():
    profile = load_module('x_profile_sync', ROOT / 'x_profile_sync.py')
    profile.private_dir(REPORT_STATE)
    lock = os.open(REPORT_STATE / '.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise RuntimeError('unsafe_report_lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        base, token, timeout = profile.client.load_config(CONFIG)
        status, code = run(profile.client.WorkbenchClient(base, token, timeout), REPORT_STATE)
        print(json.dumps({'status': status, 'result': code}, separators=(',', ':')))
        return 1 if status == 'failed' else 0
    finally:
        os.close(lock)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        print('{"status":"failed","result":"report_unavailable"}', file=sys.stderr)
        sys.exit(1)
