#!/usr/bin/env python3
"""Independent Linux host monitor for the Reader Hermes sandbox.

Off until an operator installs a root-owned, per-execution reviewed policy and
explicitly starts it. No guest-supplied flag or JSON can establish a sandbox.
The trust boundary includes the host root/systemd administrators. The monitor
checks a deliberately narrow topology and denies anything it cannot establish.
"""
from __future__ import annotations
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import socket
import socketserver
import stat
import struct
import subprocess
import sys
import time

MAX_FRAME = 8192
MAX_ENTRIES = 100000
MAX_TOTAL_BYTES = 2_000_000_000
WATCH_INTERVAL_SECONDS = 5
WATCH_MAX_SECONDS = 3900
UNIT = re.compile(r'reader-hermes-sandbox@(reader-digest|content-ops|x-ops)\.service\Z')
HASH = re.compile(r'[0-9a-f]{64}\Z')
ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9:._/-]{0,199}\Z')


def fixed_error():
    raise RuntimeError('sandbox_proof_unavailable')


def pairs(items):
    result = {}
    for key, value in items:
        if key in result:
            fixed_error()
        result[key] = value
    return result


def read_json(path, limit=65536, root_only=True):
    path = Path(path)
    if not path.is_absolute() or str(path.resolve(strict=True)) != str(path):
        fixed_error()
    for ancestor in [path.parent, *path.parent.parents]:
        info = ancestor.stat(follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            fixed_error()
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or (root_only and info.st_uid != 0) or info.st_mode & 0o022 or info.st_nlink != 1 or info.st_size > limit or os.listxattr(fd):
            fixed_error()
        raw = os.read(fd, limit + 1)
        if len(raw) > limit:
            fixed_error()
        return json.loads(raw, object_pairs_hook=pairs)
    finally:
        os.close(fd)


def digest_file(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1:
            fixed_error()
        hasher = hashlib.sha256()
        while True:
            block = os.read(fd, 65536)
            if not block:
                break
            hasher.update(block)
        return hasher.hexdigest()
    finally:
        os.close(fd)


def tree_digest(root):
    """Pin every static rootfs path, content, owner, mode and symlink target.

    Runtime mounts are checked separately in the peer's mount namespace. No
    sockets, devices, writable files or hardlinks may be preinstalled in rootfs.
    """
    entries, total = [], 0
    for current, dirs, files in os.walk(root, topdown=True, followlinks=False):
        names = sorted(dirs + files)
        for name in names:
            path = Path(current) / name
            relative = '/' + str(path.relative_to(root)).replace(os.sep, '/')
            info = path.lstat()
            if info.st_uid != 0 or (not stat.S_ISLNK(info.st_mode) and info.st_mode & 0o022):
                fixed_error()
            if stat.S_ISREG(info.st_mode):
                total += info.st_size
                if total > MAX_TOTAL_BYTES:
                    fixed_error()
                kind, payload = 'file', digest_file(path)
            elif stat.S_ISDIR(info.st_mode):
                kind, payload = 'dir', ''
            elif stat.S_ISLNK(info.st_mode):
                kind, payload = 'link', os.readlink(path)
            else:
                fixed_error()
            entries.append([relative, kind, stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid, payload])
            if len(entries) > MAX_ENTRIES:
                fixed_error()
    encoded = json.dumps(sorted(entries), ensure_ascii=True, separators=(',', ':')).encode('ascii')
    return hashlib.sha256(encoded).hexdigest()


def systemd(unit):
    properties = ['ActiveState', 'MainPID', 'ControlGroup', 'User', 'Group', 'RootDirectory', 'PrivateNetwork', 'PrivateUsers', 'NoNewPrivileges', 'ProtectSystem', 'ProtectControlGroups', 'RestrictNamespaces', 'CapabilityBoundingSet', 'AmbientCapabilities']
    result = subprocess.run(['/usr/bin/systemctl', 'show', unit, '--no-pager', *['--property=' + name for name in properties]], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True)
    if len(result.stdout) > 16384:
        fixed_error()
    values = {}
    for line in result.stdout.decode('utf-8').splitlines():
        key, sep, value = line.partition('=')
        if not sep or key in values or key not in properties:
            fixed_error()
        values[key] = value
    if set(values) != set(properties):
        fixed_error()
    return values


def peer_proc(pid):
    base = Path('/proc') / str(pid)
    status = {}
    for line in (base / 'status').read_text(encoding='ascii').splitlines():
        key, sep, value = line.partition(':')
        if sep:
            status[key] = value.strip()
    if status.get('NoNewPrivs') != '1' or status.get('CapEff') != '0000000000000000' or status.get('CapBnd') != '0000000000000000' or status.get('Seccomp') != '2':
        fixed_error()
    return base, status


def proc_cgroup(base):
    lines = (base / 'cgroup').read_text(encoding='ascii').splitlines()
    if len(lines) != 1 or not lines[0].startswith('0::'):
        fixed_error()
    return lines[0][3:]


def exact(sock, count):
    data = bytearray()
    while len(data) < count:
        chunk = sock.recv(count - len(data))
        if not chunk:
            fixed_error()
        data.extend(chunk)
    return bytes(data)


def relay_status(policy, run_id=None):
    socket_path = Path(policy['relaySocket'])
    info = socket_path.stat(follow_symlinks=False)
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != policy['relayUid'] or info.st_mode & 0o007:
        fixed_error()
    relay_unit = systemd(policy['relayUnit'])
    if relay_unit['ActiveState'] != 'active' or not relay_unit['MainPID'].isdigit():
        fixed_error()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(5)
        conn.connect(str(socket_path))
        pid, uid, _ = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
        if uid != policy['relayUid'] or pid != int(relay_unit['MainPID']):
            fixed_error()
        if run_id is not None and (not isinstance(run_id, str) or not ID.fullmatch(run_id)):
            fixed_error()
        request = {'service': 'control', 'method': 'GET', 'path': '/__reader/status', 'headers': {'runId': run_id} if run_id is not None else {}, 'body': None}
        raw = json.dumps(request, separators=(',', ':')).encode('ascii')
        conn.sendall(struct.pack('!I', len(raw)) + raw)
        size = struct.unpack('!I', exact(conn, 4))[0]
        if not 1 <= size <= MAX_FRAME:
            fixed_error()
        outer = json.loads(exact(conn, size), object_pairs_hook=pairs)
        if not isinstance(outer, dict) or set(outer) != {'status', 'contentType', 'body'} or outer['status'] != 200:
            fixed_error()
        value = json.loads(base64.b64decode(outer['body'], validate=True), object_pairs_hook=pairs)
        if not isinstance(value, dict) or set(value) != {'pid', 'active', 'readerRuns'} or value['pid'] != pid or isinstance(value['active'], bool) or not isinstance(value['active'], int) or value['active'] < 0 or not isinstance(value['readerRuns'], dict):
            fixed_error()
        return value


def inspect_sockets(base):
    """Only dedicated relay and monitor sockets may be visible to the guest."""
    root = base / 'root'
    allowed = {'/run/reader/relay.sock', '/run/reader/sandbox-attestation.sock'}
    skip = {'/proc', '/sys', '/dev'}
    count = 0
    for current, dirs, files in os.walk(root, topdown=True, followlinks=False):
        relative_dir = '/' + str(Path(current).relative_to(root)).replace(os.sep, '/')
        if relative_dir == '/.':
            relative_dir = '/'
        dirs[:] = [name for name in dirs if (relative_dir.rstrip('/') + '/' + name) not in skip]
        for name in dirs + files:
            count += 1
            if count > MAX_ENTRIES:
                fixed_error()
            path = Path(current) / name
            relative = '/' + str(path.relative_to(root)).replace(os.sep, '/')
            if stat.S_ISSOCK(path.lstat().st_mode) and relative not in allowed:
                fixed_error()


def current(policy, pid, uid, request, expected_relay=None):
    if uid != policy['sandboxUid'] or request['role'] != policy['role'] or request['jobId'] != policy['jobId'] or request['runId'] != policy['runId']:
        fixed_error()
    context = read_json(policy['contextPath'], 8192)
    if not isinstance(context, dict) or not {'role', 'jobId', 'runId'}.issubset(context) or set(context) - {'role', 'jobId', 'runId', 'nextRunAt'} or any(context[key] != request[key] for key in ('role', 'jobId', 'runId')):
        fixed_error()
    unit = systemd(policy['unit'])
    fixed = {'ActiveState': 'active', 'User': policy['unitUser'], 'Group': policy['unitGroup'], 'RootDirectory': policy['rootfs'], 'PrivateNetwork': 'yes', 'PrivateUsers': 'no', 'NoNewPrivileges': 'yes', 'ProtectSystem': 'strict', 'ProtectControlGroups': 'yes', 'RestrictNamespaces': 'yes', 'CapabilityBoundingSet': '', 'AmbientCapabilities': ''}
    if any(unit.get(key) != value for key, value in fixed.items()) or unit['ControlGroup'] != policy['controlGroup'] or not unit['MainPID'].isdigit() or int(unit['MainPID']) <= 1:
        fixed_error()
    main_pid = int(unit['MainPID'])
    base, status = peer_proc(pid)
    if status.get('Uid', '').split()[:2] != [str(uid), str(uid)] or proc_cgroup(base) != policy['controlGroup']:
        fixed_error()
    main = Path('/proc') / str(main_pid)
    if proc_cgroup(main) != policy['controlGroup'] or os.stat(base / 'ns/net').st_ino != os.stat(main / 'ns/net').st_ino or os.stat(base / 'ns/net').st_ino == os.stat('/proc/1/ns/net').st_ino or os.stat(base / 'ns/user').st_ino != os.stat('/proc/1/ns/user').st_ino:
        fixed_error()
    interfaces = [line.split(':', 1)[0].strip() for line in (base / 'net/dev').read_text(encoding='ascii').splitlines() if ':' in line]
    if interfaces != ['lo']:
        fixed_error()
    root = os.stat(base / 'root')
    if (root.st_dev, root.st_ino) != (policy['rootDevice'], policy['rootInode']):
        fixed_error()
    # Bind the exact root-controlled context and both endpoint inodes to the
    # process mount namespace; matching mount flags alone is insufficient.
    for guest, host in (('run/reader/context.json', policy['contextPath']), ('run/reader/relay.sock', policy['relaySocket']), ('run/reader/sandbox-attestation.sock', policy['socketPath'])):
        guest_info, host_info = (base / 'root' / guest).stat(), Path(host).stat(follow_symlinks=False)
        if (guest_info.st_dev, guest_info.st_ino) != (host_info.st_dev, host_info.st_ino):
            fixed_error()
    if tree_digest(Path(policy['rootfs'])) != policy['rootManifestSha256']:
        fixed_error()
    mounts = {}
    for line in (base / 'mountinfo').read_text(encoding='utf-8').splitlines():
        before, sep, after = line.partition(' - ')
        parts, tail = before.split(), after.split()
        if not sep or len(parts) < 6 or len(tail) < 2:
            fixed_error()
        name = parts[4].replace('\\040', ' ').replace('\\011', '\\t').replace('\\134', '\\')
        if name in mounts:
            fixed_error()
        mounts[name] = {'device': parts[2], 'options': parts[5], 'filesystem': tail[0]}
    if mounts != policy['mounts']:
        fixed_error()
    inspect_sockets(base)
    relay = relay_status(policy, policy['runId'] if policy['role'] == 'reader-digest' else None)
    if expected_relay is not None and relay['pid'] != expected_relay:
        fixed_error()
    return main_pid, relay


def process_identity(pid, expected_script, script_sha, python_path):
    base, status = peer_proc(pid)
    args = (base / 'cmdline').read_bytes().split(b'\0')
    if len(args) < 3:
        fixed_error()
    script = args[1].decode('utf-8')
    if expected_script == 'adapter':
        if not re.fullmatch(r'/proc/self/fd/[0-9]+', script):
            fixed_error()
        fd = int(script.rsplit('/', 1)[1])
        path = base / 'fd' / str(fd)
        # Follow this kernel-owned fd link; the pinned source in rootfs is
        # checked independently against its reviewed digest below.
        info = path.stat()
        if not stat.S_ISREG(info.st_mode):
            fixed_error()
    elif script != expected_script:
        fixed_error()
    source = base / 'root' / policy_source_path(expected_script)
    if expected_script == 'adapter' and (info.st_dev, info.st_ino) != (source.stat().st_dev, source.stat().st_ino):
        fixed_error()
    interpreter = base / 'root' / python_path.lstrip('/')
    expected_interpreter = interpreter.stat(follow_symlinks=False)
    actual_interpreter = (base / 'exe').stat()
    if not stat.S_ISREG(expected_interpreter.st_mode) or expected_interpreter.st_uid != 0 or expected_interpreter.st_mode & 0o022 or (expected_interpreter.st_dev, expected_interpreter.st_ino) != (actual_interpreter.st_dev, actual_interpreter.st_ino):
        fixed_error()
    if digest_file(source) != script_sha:
        fixed_error()
    return status


def policy_source_path(script):
    return 'opt/reader-workbench/integration/hermes/hermes_adapter_0215.py' if script == 'adapter' else script.lstrip('/')


def quiescent(policy, pid, main_pid, relay_pid):
    control = Path('/sys/fs/cgroup') / policy['controlGroup'].lstrip('/') / 'cgroup.procs'
    ids = [int(line) for line in control.read_text(encoding='ascii').splitlines()]
    if len(ids) != 4 or len(set(ids)) != 4 or pid not in ids or main_pid not in ids:
        fixed_error()
    expected = {
      '/opt/reader-workbench/integration/hermes/sandbox_guest.py': policy['guestSha256'],
      '/opt/reader-workbench/integration/hermes/relay_loopback_gateway.py': policy['gatewaySha256'],
      '/opt/reader-workbench/integration/hermes/scheduled_runner.py': policy['runnerSha256'],
      'adapter': policy['adapterSha256'],
    }
    seen = set()
    for item in ids:
        base = Path('/proc') / str(item)
        if proc_cgroup(base) != policy['controlGroup']:
            fixed_error()
        args = (base / 'cmdline').read_bytes().split(b'\0')
        if len(args) < 3:
            fixed_error()
        script = args[1].decode('utf-8')
        name = 'adapter' if re.fullmatch(r'/proc/self/fd/[0-9]+', script) else script
        if name not in expected or name in seen or (name == 'adapter') != (item == pid) or (name.endswith('/sandbox_guest.py')) != (item == main_pid):
            fixed_error()
        status = process_identity(item, name, expected[name], policy['pythonPath'])
        if status.get('Uid', '').split()[:2] != [str(policy['sandboxUid']), str(policy['sandboxUid'])]:
            fixed_error()
        # A still-running or detached agent worker cannot be declared complete.
        if name == 'adapter' and status.get('Threads') != '1':
            fixed_error()
        seen.add(name)
    if seen != set(expected):
        fixed_error()
    # The sandbox UID is dedicated to this cgroup; no same-UID process outside
    # the cgroup may reach the credential-injecting relay.
    for entry in os.scandir('/proc'):
        if not entry.name.isdigit():
            continue
        try:
            lines = (Path(entry.path) / 'status').read_text(encoding='ascii').splitlines()
            uid_line = next(line for line in lines if line.startswith('Uid:'))
            if uid_line.split()[1] == str(policy['sandboxUid']) and int(entry.name) not in ids:
                fixed_error()
        except FileNotFoundError:
            continue
    relay = relay_status(policy, policy['runId'] if policy['role'] == 'reader-digest' else None)
    if relay['pid'] != relay_pid or relay['active'] != 0 or (policy['role'] == 'reader-digest' and relay['readerRuns'].get(policy['runId'], 'none') not in ('none', 'finished')):
        fixed_error()
    return True


def load_policy(path):
    value = read_json(path)
    fields = {'format', 'socketPath', 'socketGroup', 'sandboxUid', 'unit', 'unitUser', 'unitGroup', 'controlGroup', 'rootfs', 'rootDevice', 'rootInode', 'rootManifestSha256', 'pythonPath', 'mounts', 'contextPath', 'role', 'jobId', 'runId', 'relaySocket', 'relayUid', 'relayUnit', 'guestSha256', 'gatewaySha256', 'runnerSha256', 'adapterSha256'}
    if not isinstance(value, dict) or set(value) != fields or value['format'] != 'reader-hermes-sandbox-policy/1':
        fixed_error()
    match = UNIT.fullmatch(value['unit']) if isinstance(value['unit'], str) else None
    if not match or match.group(1) != value['role'] or not all(isinstance(value[key], str) and ID.fullmatch(value[key]) for key in ('jobId', 'runId')):
        fixed_error()
    for key in ('socketGroup', 'sandboxUid', 'rootDevice', 'rootInode'):
        if isinstance(value[key], bool) or not isinstance(value[key], int) or value[key] <= 0:
            fixed_error()
    # A root-owned relay is supported when host procfs access to another UID's
    # namespace requires it. Host root is already an explicit trust boundary;
    # the relay still accepts only its configured guest UID and root controls.
    if isinstance(value['relayUid'], bool) or not isinstance(value['relayUid'], int) or value['relayUid'] < 0:
        fixed_error()
    for key in ('rootManifestSha256', 'guestSha256', 'gatewaySha256', 'runnerSha256', 'adapterSha256'):
        if not isinstance(value[key], str) or not HASH.fullmatch(value[key]):
            fixed_error()
    for key in ('socketPath', 'rootfs', 'contextPath', 'relaySocket'):
        if not isinstance(value[key], str) or not Path(value[key]).is_absolute() or '..' in Path(value[key]).parts:
            fixed_error()
    if not isinstance(value['pythonPath'], str) or not value['pythonPath'].startswith('/') or '..' in Path(value['pythonPath']).parts:
        fixed_error()
    if not isinstance(value['controlGroup'], str) or not value['controlGroup'].startswith('/system.slice/') or '..' in Path(value['controlGroup']).parts or not isinstance(value['mounts'], dict) or '/' not in value['mounts']:
        fixed_error()
    if not isinstance(value['relayUnit'], str) or not re.fullmatch(r'[A-Za-z0-9@_.:-]+\.service', value['relayUnit']):
        fixed_error()
    root = Path(value['rootfs'])
    rootinfo = root.stat(follow_symlinks=False)
    if not stat.S_ISDIR(rootinfo.st_mode) or rootinfo.st_uid != 0 or rootinfo.st_mode & 0o022 or str(root.resolve(strict=True)) != str(root) or (rootinfo.st_dev, rootinfo.st_ino) != (value['rootDevice'], value['rootInode']):
        fixed_error()
    return value


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = False
    def __init__(self, socket_path, policy):
        self.policy = policy
        super().__init__(socket_path, Handler)


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        capability = None
        complete = False
        try:
            # A partial frame must not indefinitely suspend the host watch.
            self.request.settimeout(5)
            pid, uid, _ = struct.unpack('3i', self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
            pidfd = os.pidfd_open(pid, 0)
            try:
                first = self._receive()
                self._shape(first, 'acquire')
                main_pid, relay = current(self.server.policy, pid, uid, first)
                if relay['active'] != 0 or not quiescent(self.server.policy, pid, main_pid, relay['pid']):
                    fixed_error()
                capability = secrets.token_hex(32)
                self._send(first, True, capability)
                follow = self._receive_watched(first, pid, uid, pidfd, main_pid, relay['pid'])
                self._shape(follow, 'quiescent')
                if follow['capability'] != capability or any(follow[key] != first[key] for key in ('role', 'jobId', 'runId')):
                    fixed_error()
                poller = select.poll()
                poller.register(pidfd, select.POLLIN)
                if poller.poll(0):
                    fixed_error()
                new_main, _ = current(self.server.policy, pid, uid, follow, relay['pid'])
                if new_main != main_pid or not quiescent(self.server.policy, pid, main_pid, relay['pid']):
                    fixed_error()
                self._send(follow, True, capability)
                complete = True
            finally:
                os.close(pidfd)
        except Exception:
            # Disconnect is denial, never success or cleanup of another run.
            return
        finally:
            if capability is not None and not complete:
                # A lost monitor session cannot be allowed to keep doing work.
                # The supervisor's durable barrier still requires review; stop
                # does not establish whether a remote write already completed.
                try:
                    subprocess.run(['/usr/bin/systemctl', 'stop', self.server.policy['unit']],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, timeout=20, check=True)
                except Exception:
                    pass  # The launcher also observes/tears down the unit.

    def _receive_watched(self, first, pid, uid, pidfd, main_pid, relay_pid):
        poller = select.poll()
        poller.register(pidfd, select.POLLIN | select.POLLHUP | select.POLLERR)
        poller.register(self.request, select.POLLIN | select.POLLHUP | select.POLLERR)
        deadline = time.monotonic() + WATCH_MAX_SECONDS
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                fixed_error()
            events = poller.poll(int(min(WATCH_INTERVAL_SECONDS, remaining) * 1000))
            # Recheck before accepting the final frame too, including when the
            # socket became readable immediately after the previous check.
            if any(fd == pidfd for fd, _ in events):
                fixed_error()
            observed_main, _ = current(self.server.policy, pid, uid, first, relay_pid)
            if observed_main != main_pid:
                fixed_error()
            for fd, flags in events:
                if fd == self.request.fileno():
                    if flags & (select.POLLHUP | select.POLLERR | select.POLLNVAL):
                        fixed_error()
                    if flags & select.POLLIN:
                        return self._receive()

    def _receive(self):
        size = struct.unpack('!I', exact(self.request, 4))[0]
        if not 1 <= size <= MAX_FRAME:
            fixed_error()
        return json.loads(exact(self.request, size), object_pairs_hook=pairs)

    def _shape(self, data, operation):
        keys = {'protocol', 'operation', 'nonce', 'role', 'jobId', 'runId'} | ({'capability'} if operation == 'quiescent' else set())
        if not isinstance(data, dict) or set(data) != keys or data.get('protocol') != 'reader-hermes-sandbox/1' or data.get('operation') != operation or not isinstance(data.get('nonce'), str) or not HASH.fullmatch(data['nonce']):
            fixed_error()

    def _send(self, request, allowed, capability):
        value = {key: request[key] for key in ('protocol', 'operation', 'nonce', 'role', 'jobId', 'runId')}
        value.update(allowed=allowed, capability=capability)
        encoded = json.dumps(value, separators=(',', ':')).encode('ascii')
        self.request.sendall(struct.pack('!I', len(encoded)) + encoded)


def main():
    # No default policy and no implicit host path. Nothing happens on import.
    if os.geteuid() != 0 or os.name != 'posix' or not hasattr(os, 'pidfd_open') or len(sys.argv) != 3 or sys.argv[1] != '--policy':
        return 1
    policy = load_policy(sys.argv[2])
    path = Path(policy['socketPath'])
    parent = path.parent.stat(follow_symlinks=False)
    if parent.st_uid != 0 or not stat.S_ISDIR(parent.st_mode) or parent.st_mode & 0o022 or os.path.lexists(path):
        return 1
    previous = os.umask(0o077)
    try:
        with Server(str(path), policy) as server:
            os.chown(path, 0, policy['socketGroup'], follow_symlinks=False)
            os.chmod(path, 0o660, follow_symlinks=False)
            server.serve_forever()
    finally:
        os.umask(previous)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
