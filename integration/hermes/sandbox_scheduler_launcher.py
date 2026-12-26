#!/usr/bin/env python3
"""Root launcher for approved Hermes cron executions; not installed by import.

The caller only identifies a role. Host kernel peer credentials, the caller's
actual parent, and the pinned Hermes executions ledger determine job/run IDs.
This service must be installed under an independent reviewed root policy. It
never reads model/workbench secrets or invokes external delivery.
"""
from __future__ import annotations
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import select
import signal
import socket
import socketserver
import sqlite3
import stat
import struct
import subprocess
import sys
import time
import urllib.parse
import sandbox_host_monitor as monitor

ROLES = ('reader-digest', 'content-ops', 'x-ops')
MAX_FRAME = 8192


def deny():
    raise RuntimeError('launcher_unavailable')


def bounded_path(value):
    path = Path(value)
    if not path.is_absolute() or str(path.resolve(strict=True)) != str(path):
        deny()
    return path


def private_dir(value, owner=0):
    path = bounded_path(value)
    for part in [path, *path.parents]:
        info = part.stat(follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, owner) or info.st_mode & 0o022:
            deny()
    info = path.stat(follow_symlinks=False)
    if info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o700:
        deny()
    return path


def secure_data(path, owner, maximum=65536):
    path = bounded_path(path)
    for ancestor in [path.parent, *path.parent.parents]:
        info = ancestor.stat(follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, owner) or info.st_mode & 0o022:
            deny()
    info = path.stat(follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, owner) or info.st_mode & 0o022 or info.st_nlink != 1 or info.st_size > maximum or os.listxattr(path):
        deny()
    return info


def write_once(directory, name, value, mode=0o600, group=None):
    encoded = json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(',', ':')).encode('ascii')
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, mode, dir_fd=directory)
    try:
        if group is not None:
            os.fchown(fd, 0, group)
        os.fchmod(fd, mode)
        offset = 0
        while offset < len(encoded):
            written = os.write(fd, encoded[offset:])
            if written <= 0:
                deny()
            offset += written
        os.fsync(fd)
        info = os.fstat(fd)
        os.fsync(directory)
        return info.st_dev, info.st_ino
    finally:
        os.close(fd)


def process(pid):
    base = Path('/proc') / str(pid)
    info = {}
    for line in (base / 'status').read_text(encoding='ascii').splitlines():
        key, sep, value = line.partition(':')
        if sep:
            info[key] = value.strip()
    uid = int(info['Uid'].split()[0])
    parent = int(info['PPid'])
    # Hermes 0.21.5 records Linux /proc field 22, as implemented by its
    # gateway.status.get_process_start_time. Refuse missing fingerprints.
    start = int((base / 'stat').read_text(encoding='utf-8').split()[21])
    if start <= 0:
        deny()
    return uid, parent, start


def execution(policy, role, peer_pid, peer_uid):
    item = policy['roles'][role]
    caller_uid, parent, _ = process(peer_pid)
    parent_uid, _grandparent, parent_start = process(parent)
    if caller_uid != peer_uid or peer_uid != policy['schedulerUid'] or parent_uid != peer_uid:
        deny()
    peer_cmd = (Path('/proc') / str(peer_pid) / 'cmdline').read_bytes().split(b'\0')
    if len(peer_cmd) < 3 or peer_cmd[1].decode('utf-8') != item['triggerPath']:
        deny()
    if monitor.digest_file(item['triggerPath']) != item['triggerSha256'] or monitor.digest_file(policy['triggerCommonPath']) != policy['triggerCommonSha256']:
        deny()
    caller_binary = (Path('/proc') / str(peer_pid) / 'exe').stat()
    parent_base = Path('/proc') / str(parent)
    parent_binary = (parent_base / 'exe').stat()
    # Only the dedicated restart-safe scheduler worker may invoke this path.
    # Its freshly imported module must come from the fixed source checkout;
    # an in-process, long-lived gateway cannot prove its loaded module version.
    worker_args = (parent_base / 'cmdline').read_bytes().split(b'\0')
    if len(worker_args) < 8 or worker_args[1:3] != [b'-m', b'cron.scheduler'] or b'--external-worker-file' not in worker_args or b'--ack-file' not in worker_args:
        deny()
    worker_cwd = (parent_base / 'cwd').stat()
    approved_cwd = Path(policy['schedulerSourceRoot']).stat(follow_symlinks=False)
    if (worker_cwd.st_dev, worker_cwd.st_ino) != (approved_cwd.st_dev, approved_cwd.st_ino):
        deny()
    pinned_binary = Path(policy['schedulerPython']).stat(follow_symlinks=False)
    if (caller_binary.st_dev, caller_binary.st_ino) != (pinned_binary.st_dev, pinned_binary.st_ino) or (parent_binary.st_dev, parent_binary.st_ino) != (pinned_binary.st_dev, pinned_binary.st_ino) or monitor.digest_file(policy['schedulerPython']) != policy['schedulerPythonSha256']:
        deny()
    for source in policy['schedulerSources']:
        if monitor.digest_file(source['path']) != source['sha256']:
            deny()
    db = policy['executionsDb']
    before = secure_data(db, policy['schedulerUid'], 2_000_000_000)
    uri = 'file:' + urllib.parse.quote(db, safe='/') + '?mode=ro'
    connection = sqlite3.connect(uri, uri=True, timeout=3)
    try:
        rows = connection.execute("SELECT id,job_id,pid,process_started_at,status FROM executions WHERE job_id=? AND pid=? AND status='running' LIMIT 2", (item['jobId'], parent)).fetchall()
    finally:
        connection.close()
    after = os.stat(db, follow_symlinks=False)
    if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino) or len(rows) != 1:
        deny()
    run_id, job_id, owner_pid, start, status = rows[0]
    if not isinstance(run_id, str) or not re.fullmatch(r'[a-f0-9]{32}', run_id) or job_id != item['jobId'] or owner_pid != parent or start != parent_start or status != 'running':
        deny()
    return {'role': role, 'jobId': job_id, 'runId': run_id}, parent


def unit_status(unit):
    properties = ('ActiveState', 'Result', 'ExecMainStatus')
    result = subprocess.run(['/usr/bin/systemctl', 'show', unit, '--no-pager', *['--property=' + field for field in properties]], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True)
    if len(result.stdout) > 8192:
        deny()
    values = dict(line.split('=', 1) for line in result.stdout.decode('utf-8').splitlines() if '=' in line)
    if set(values) != set(properties):
        deny()
    return values


def systemctl(action, unit):
    subprocess.run(['/usr/bin/systemctl', action, unit], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20, check=True)


def safe_unlink(directory, name, expected):
    info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    if (info.st_dev, info.st_ino) != expected:
        deny()
    os.unlink(name, dir_fd=directory)
    os.fsync(directory)


def launch(policy, role, peer_pid, peer_uid):
    context, parent = execution(policy, role, peer_pid, peer_uid)
    item = policy['roles'][role]
    state = private_dir(policy['stateDir'])
    role_dir = state / role
    info = role_dir.stat(follow_symlinks=False)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
        deny()
    directory = os.open(role_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    lock = os.open('role.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
    monitor_proc = None
    context_identity = policy_identity = socket_identity = None
    started = False
    try:
        if os.fstat(lock).st_uid != 0 or stat.S_IMODE(os.fstat(lock).st_mode) != 0o600 or os.fstat(lock).st_nlink != 1:
            deny()
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old = unit_status(item['unit'])
        if old['ActiveState'] not in ('inactive', 'failed'):
            deny()
        # A durable reservation means a disconnected caller or launcher crash
        # cannot replay the same scheduler execution automatically.
        ledger_name = 'execution-' + hashlib.sha256((role + ':' + context['runId']).encode('ascii')).hexdigest() + '.json'
        write_once(directory, ledger_name, {'format': 'reader-hermes-launch/1', **context, 'phase': 'reserved'})
        policy_data = monitor.read_json(item['monitorPolicy'])
        if not isinstance(policy_data, dict) or policy_data.get('role') != role or policy_data.get('jobId') != context['jobId'] or policy_data.get('unit') != item['unit'] or policy_data.get('socketPath') != str(role_dir / 'sandbox-attestation.sock') or policy_data.get('contextPath') != str(role_dir / 'context.json'):
            deny()
        policy_data = {**policy_data, 'runId': context['runId']}
        context_identity = write_once(directory, 'context.json', context, 0o440, item['sandboxGroup'])
        policy_identity = write_once(directory, 'monitor-policy.json', policy_data)
        if monitor.digest_file(policy['monitorProgram']) != policy['monitorProgramSha256'] or monitor.digest_file(policy['monitorPython']) != policy['monitorPythonSha256']:
            deny()
        monitor_proc = subprocess.Popen([policy['monitorPython'], policy['monitorProgram'], '--policy', str(role_dir / 'monitor-policy.json')], cwd='/', stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True, env={'PATH': os.defpath, 'LANG': 'C.UTF-8'})
        deadline = time.monotonic() + 15
        socket_path = role_dir / 'sandbox-attestation.sock'
        while True:
            if monitor_proc.poll() is not None or time.monotonic() >= deadline:
                deny()
            try:
                socket_info = socket_path.stat(follow_symlinks=False)
                if not stat.S_ISSOCK(socket_info.st_mode) or socket_info.st_uid != 0:
                    deny()
                socket_identity = socket_info.st_dev, socket_info.st_ino
                break
            except FileNotFoundError:
                time.sleep(.1)
        peer_fd, parent_fd = os.pidfd_open(peer_pid, 0), os.pidfd_open(parent, 0)
        try:
            poller = select.poll()
            poller.register(peer_fd, select.POLLIN)
            poller.register(parent_fd, select.POLLIN)
            if poller.poll(0):
                deny()
            systemctl('start', item['unit'])
            started = True
            deadline = time.monotonic() + policy['timeoutSeconds']
            while True:
                if poller.poll(0) or monitor_proc.poll() is not None or time.monotonic() >= deadline:
                    deny()
                state = unit_status(item['unit'])
                if state['ActiveState'] in ('inactive', 'failed'):
                    if state['ActiveState'] != 'inactive' or state['Result'] != 'success' or state['ExecMainStatus'] != '0':
                        deny()
                    write_once(directory, ledger_name + '.done', {'format': 'reader-hermes-launch/1', **context, 'phase': 'unit_complete'})
                    return
                if state['ActiveState'] not in ('active', 'activating'):
                    deny()
                time.sleep(.5)
        finally:
            os.close(parent_fd)
            os.close(peer_fd)
    finally:
        # Preserve all per-role evidence if the guest or monitor cannot be
        # confirmed stopped. It must prevent an automatic new invocation.
        teardown_safe = not started
        if started:
            try:
                systemctl('stop', item['unit'])
                teardown_safe = unit_status(item['unit'])['ActiveState'] == 'inactive'
            except Exception:
                teardown_safe = False
        if monitor_proc is not None:
            try:
                os.killpg(monitor_proc.pid, signal.SIGTERM)
                monitor_proc.wait(timeout=5)
            except ProcessLookupError:
                teardown_safe = teardown_safe and monitor_proc.poll() is not None
            except subprocess.TimeoutExpired:
                teardown_safe = False
        try:
            if teardown_safe:
                if socket_identity is not None:
                    safe_unlink(directory, 'sandbox-attestation.sock', socket_identity)
                if context_identity is not None:
                    safe_unlink(directory, 'context.json', context_identity)
                if policy_identity is not None:
                    safe_unlink(directory, 'monitor-policy.json', policy_identity)
        finally:
            os.close(lock)
            os.close(directory)



class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    def __init__(self, path, policy):
        self.policy = policy
        super().__init__(path, Handler)


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            self.request.settimeout(self.server.policy['timeoutSeconds'] + 60)
            pid, uid, _ = struct.unpack('3i', self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
            size = struct.unpack('!I', monitor.exact(self.request, 4))[0]
            if not 1 <= size <= MAX_FRAME:
                deny()
            request = json.loads(monitor.exact(self.request, size), object_pairs_hook=monitor.pairs)
            if not isinstance(request, dict) or set(request) != {'protocol', 'role'} or request['protocol'] != 'reader-hermes-trigger/1' or request['role'] not in ROLES:
                deny()
            launch(self.server.policy, request['role'], pid, uid)
            result = {'status': 'unit_complete'}
        except Exception:
            result = {'status': 'blocked_or_unknown'}
        payload = json.dumps(result, separators=(',', ':')).encode('ascii')
        try:
            self.request.sendall(struct.pack('!I', len(payload)) + payload)
        except OSError:
            pass


def load_policy(path):
    value = monitor.read_json(path)
    fields = {'format', 'socketPath', 'socketGroup', 'schedulerUid', 'schedulerPython', 'schedulerPythonSha256', 'schedulerSourceRoot', 'schedulerSources', 'executionsDb', 'stateDir', 'monitorProgram', 'monitorProgramSha256', 'monitorPython', 'monitorPythonSha256', 'triggerCommonPath', 'triggerCommonSha256', 'timeoutSeconds', 'roles'}
    if not isinstance(value, dict) or set(value) != fields or value['format'] != 'reader-hermes-launcher-policy/1' or not isinstance(value['roles'], dict) or set(value['roles']) != set(ROLES):
        deny()
    for key in ('socketGroup', 'schedulerUid', 'timeoutSeconds'):
        if isinstance(value[key], bool) or not isinstance(value[key], int) or value[key] < (1 if key != 'schedulerUid' else 0):
            deny()
    if value['timeoutSeconds'] > 3600:
        deny()
    for key in ('schedulerPythonSha256', 'monitorProgramSha256', 'monitorPythonSha256', 'triggerCommonSha256'):
        if not isinstance(value[key], str) or not monitor.HASH.fullmatch(value[key]):
            deny()
    if not isinstance(value['schedulerSources'], list) or len(value['schedulerSources']) < 5 or len(value['schedulerSources']) > 100:
        deny()
    for source in value['schedulerSources']:
        if not isinstance(source, dict) or set(source) != {'path', 'sha256'} or not isinstance(source['sha256'], str) or not monitor.HASH.fullmatch(source['sha256']):
            deny()
        bounded_path(source['path'])
    source_root = bounded_path(value['schedulerSourceRoot'])
    required_sources = {'cron/scheduler.py', 'cron/scheduler_script.py', 'cron/jobs.py', 'cron/executions.py', 'gateway/status.py'}
    source_paths = {source['path'] for source in value['schedulerSources']}
    if not {str(source_root / name) for name in required_sources}.issubset(source_paths) or len(source_paths) != len(value['schedulerSources']):
        deny()
    for key in ('schedulerPython', 'executionsDb', 'stateDir', 'monitorProgram', 'monitorPython', 'triggerCommonPath'):
        bounded_path(value[key])
    socket_path = Path(value['socketPath'])
    if str(socket_path) != '/run/reader-hermes/launcher.sock' or not socket_path.is_absolute() or str(socket_path.parent.resolve(strict=True)) != str(socket_path.parent):
        deny()
    for role, item in value['roles'].items():
        if not isinstance(item, dict) or set(item) != {'jobId', 'triggerPath', 'triggerSha256', 'monitorPolicy', 'sandboxGroup', 'unit'} or not isinstance(item['jobId'], str) or not monitor.ID.fullmatch(item['jobId']) or not isinstance(item['triggerSha256'], str) or not monitor.HASH.fullmatch(item['triggerSha256']) or isinstance(item['sandboxGroup'], bool) or not isinstance(item['sandboxGroup'], int) or item['sandboxGroup'] <= 0 or item['unit'] != 'reader-hermes-sandbox@' + role + '.service':
            deny()
        bounded_path(item['triggerPath'])
        bounded_path(item['monitorPolicy'])
    return value


def main():
    if os.name != 'posix' or os.geteuid() != 0 or not hasattr(os, 'pidfd_open') or len(sys.argv) != 3 or sys.argv[1] != '--policy':
        return 1
    policy = load_policy(sys.argv[2])
    path = Path(policy['socketPath'])
    parent = path.parent.stat(follow_symlinks=False)
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_mode & 0o022 or os.path.lexists(path):
        return 1
    old = os.umask(0o077)
    try:
        with Server(str(path), policy) as server:
            os.chown(path, 0, policy['socketGroup'], follow_symlinks=False)
            os.chmod(path, 0o660, follow_symlinks=False)
            server.serve_forever()
    finally:
        os.umask(old)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
