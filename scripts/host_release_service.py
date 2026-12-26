#!/usr/bin/python3 -I
"""Start one Owner-reviewed, status-only runner and serve its local channel.

This is NOT a migration runner: the only accepted command is the bundled
read-only status client, with no media/state mounts, no secrets in environment,
and no access to Docker. Both messages return mayCommit/mayRelease=false.

The controller must be installed as trusted root-owned host code and invoked
only by an explicitly enabled host service. Nothing happens on import. A crash
leaves durable intent and may leave the runner running; ExecStopPost should call
cleanup_dormant_runner(). Neither function opens a production maintenance gate.
"""
import fcntl
import hashlib
import json
import os
import re
import socket
import stat
import sys

import host_docker_runner_binding as binding_module
import host_hba_backup as backup
import host_maintenance_journal as journal_module
import host_quarantine_approval as approval
import host_release_peer as peer_module
import host_release_status_channel as status_module
import host_writer_quarantine as writer

_HASH = re.compile(r'^[0-9a-f]{64}$')
_CONTROL = '/run/reader-release-control'
_SOCKET = _CONTROL + '/control.sock'
_ALLOWED_ENV = {'PATH', 'NODE_VERSION', 'YARN_VERSION', 'NODE_ENV', 'NEXT_TELEMETRY_DISABLED', 'PORT', 'HOSTNAME'}


class ReleaseServiceError(RuntimeError):
    pass


def _fail():
    raise ReleaseServiceError('Host status service unavailable, incomplete or requires manual recovery.')


def _load_policy():
    writer_policy, writer_hash = writer._policy()
    # Clone-only writer policy explicitly disables the separate status runner.
    if writer_policy.get('version') == 2 and writer_policy.get('runnerServicePolicySha256') is None:
        _fail()
    raw = approval._read_file('runner-service.json', 0o600, 4096)
    digest = hashlib.sha256(raw).hexdigest()
    config = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    if (type(config) is not dict or set(config) != {'format', 'generation', 'profileSha256', 'runnerPolicySha256'}
            or config['format'] != 'reader-status-service/1' or config['generation'] != writer_policy['generation']
            or type(config['profileSha256']) is not str or not _HASH.fullmatch(config['profileSha256'])
            or config['runnerPolicySha256'] != writer_policy['runnerPolicySha256']
            or digest != writer_policy['runnerServicePolicySha256']):
        _fail()
    raw_runner = approval._read_file('runner-binding.json', 0o600, 4096)
    if hashlib.sha256(raw_runner).hexdigest() != config['runnerPolicySha256']:
        _fail()
    runner = binding_module._policy(json.loads(raw_runner.decode('utf8'), object_pairs_hook=writer._unique))
    return writer_policy, writer_hash, config, digest, runner


def _genesis(store, writer_policy, writer_hash):
    records = store.snapshot()
    if (not records or records[0]['state'] != 'PREPARING' or records[0]['generation'] != writer_policy['generation']
            or records[0]['evidence'] != writer_hash):
        _fail()
    return records


class _SessionJournal:
    """Pre-provisioned root-owned ext4 journal, never auto-cleared or resumed."""
    def __init__(self, fresh):
        self.fds = []; self.links = []
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            self.root = os.open('/', flags); self.fds.append(self.root)
            self.root_id = backup._id(backup._dir(self.root)); parent = self.root
            for part in ('var', 'lib', 'reader-workbench', 'runner-session'):
                child = os.open(part, flags, dir_fd=parent); self.fds.append(child)
                ident = backup._id(backup._dir(child, part == 'runner-session')); self.links.append((parent, part, child, ident)); parent = child
            self.directory = parent; self.mount_id = backup._mount(parent)
            self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
            self.fds.append(self.lock); self.lock_id = backup._id(backup._file(self.lock, 0o600, True))
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB); self.check()
            names = sorted(os.listdir(parent))
            if fresh and names != ['.lock']:
                _fail()
            if not fresh and ('.lock' not in names or 'intent.json' not in names or any(n not in ('.lock', 'intent.json', 'started.json', 'stopped.json') for n in names)):
                _fail()
        except Exception:
            self.close(); raise

    def check(self):
        if backup._id(backup._dir(self.root)) != self.root_id or backup._id(os.stat('/', follow_symlinks=False)) != self.root_id:
            _fail()
        for upper, part, child, ident in self.links:
            if (backup._id(backup._dir(child, part == 'runner-session')) != ident
                    or backup._id(os.stat(part, dir_fd=upper, follow_symlinks=False)) != ident):
                _fail()
        if (backup._mount(self.directory) != self.mount_id or backup._id(backup._file(self.lock, 0o600, True)) != self.lock_id
                or backup._id(os.stat('.lock', dir_fd=self.directory, follow_symlinks=False)) != self.lock_id):
            _fail()

    def write(self, name, value):
        if name not in ('intent.json', 'started.json', 'stopped.json'):
            _fail()
        self.check(); body = (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        if len(body) > 4096: _fail()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=self.directory)
        try:
            data = memoryview(body)
            while data:
                count = os.write(fd, data)
                if count <= 0: _fail()
                data = data[count:]
            backup._file(fd, 0o600); os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(self.directory); self.check()

    def read_intent(self):
        self.check(); fd = os.open('intent.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self.directory)
        try:
            before = backup._file(fd, 0o600); raw = backup._read(fd, before)
            if (backup._content_id(os.fstat(fd)) != backup._content_id(before)
                    or backup._content_id(os.stat('intent.json', dir_fd=self.directory, follow_symlinks=False)) != backup._content_id(before)):
                _fail()
        finally:
            os.close(fd)
        result = json.loads(raw.decode('ascii'), object_pairs_hook=writer._unique)
        if raw != (json.dumps(result, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii'):
            _fail()
        return result

    def close(self):
        for fd in reversed(self.fds): os.close(fd)
        self.fds = []


def _control_dir():
    root = os.lstat('/run'); d = os.lstat(_CONTROL)
    if (not stat.S_ISDIR(root.st_mode) or root.st_uid != 0 or root.st_mode & 0o022
            or not stat.S_ISDIR(d.st_mode) or d.st_uid != 0 or d.st_gid != 101
            or stat.S_IMODE(d.st_mode) != 0o750 or not backup._known_xattrs(_CONTROL)):
        _fail()
    return (d.st_dev, d.st_ino)


def _client_config(config):
    fd = os.open(_CONTROL + '/client.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    try:
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_gid != 0 or before.st_nlink != 1
                or stat.S_IMODE(before.st_mode) != 0o644 or not 0 < before.st_size <= 1024 or not backup._known_xattrs(fd)):
            _fail()
        data = backup._read(fd, before)
        if (backup._content_id(os.fstat(fd)) != backup._content_id(before)
                or backup._content_id(os.lstat(_CONTROL + '/client.json')) != backup._content_id(before)):
            _fail()
    finally:
        os.close(fd)
    value = json.loads(data.decode('utf8'), object_pairs_hook=writer._unique)
    if value != {'profileSha256': config['profileSha256'], 'generation': config['generation']}:
        _fail()


def _runner_config(runner, must_be_running):
    fmt = ('{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}\t{{json .HostConfig.RestartPolicy.Name}}'
           '\t{{json .Config.Entrypoint}}\t{{json .Config.Cmd}}\t{{json .Config.Env}}\t{{json .Config.User}}'
           '\t{{json .HostConfig.ReadonlyRootfs}}\t{{json .HostConfig.Privileged}}\t{{json .HostConfig.NetworkMode}}'
           '\t{{json .HostConfig.PidMode}}\t{{json .HostConfig.IpcMode}}\t{{json .HostConfig.CapDrop}}\t{{json .HostConfig.CapAdd}}'
           '\t{{json .HostConfig.SecurityOpt}}\t{{json .HostConfig.Devices}}\t{{json .HostConfig.DeviceRequests}}'
           '\t{{json .HostConfig.PortBindings}}\t{{json .Mounts}}')
    raw = binding_module._exec(['container', 'inspect', '--format', fmt, runner['runnerId']])
    values = [json.loads(part) for part in raw.rstrip('\n').split('\t')]
    if len(values) != 21: _fail()
    (identifier, name, image, running, restart, entry, cmd, env, user, root_readonly, privileged,
     network, pid_mode, ipc_mode, cap_drop, cap_add, security, devices, requests, ports, mounts) = values
    if (identifier != runner['runnerId'] or name != '/' + runner['runnerName'] or image != runner['runnerImage']
            or running is not must_be_running or restart != 'no' or entry != ['/usr/local/bin/node']
            or cmd != ['/app/release-status/client.cjs'] or user != '100:101' or root_readonly is not True
            or privileged is not False or network != runner['networkName'] or pid_mode not in ('', 'private')
            or ipc_mode not in ('', 'private') or cap_drop != ['ALL'] or cap_add not in (None, [])
            or type(security) is not list or not any(x in ('no-new-privileges', 'no-new-privileges:true') for x in security)
            or devices not in (None, []) or requests not in (None, []) or ports not in (None, {})):
        _fail()
    if type(env) is not list or len(env) > 32:
        _fail()
    names = set()
    for item in env:
        if type(item) is not str or '=' not in item:
            _fail()
        key, _ = item.split('=', 1)
        if key not in _ALLOWED_ENV or key in names:
            _fail()
        names.add(key)
    if (type(mounts) is not list or len(mounts) != 1 or type(mounts[0]) is not dict
            or mounts[0].get('Type') != 'bind' or mounts[0].get('Source') != _CONTROL
            or mounts[0].get('Destination') != _CONTROL or mounts[0].get('RW') is not False):
        _fail()


def _stop(runner):
    # Fixed full container ID only; identity/image/name must still match.
    raw = binding_module._exec(['container', 'inspect', '--format', '{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}', runner['runnerId']])
    values = [json.loads(part) for part in raw.rstrip('\n').split('\t')]
    if len(values) != 4 or values[:3] != [runner['runnerId'], '/' + runner['runnerName'], runner['runnerImage']] or type(values[3]) is not bool:
        _fail()
    if values[3]:
        binding_module._exec(['container', 'stop', '--time', '10', runner['runnerId']])
    raw = binding_module._exec(['container', 'inspect', '--format', '{{json .Id}}\t{{json .State.Running}}', runner['runnerId']])
    if [json.loads(part) for part in raw.rstrip('\n').split('\t')] != [runner['runnerId'], False]:
        _fail()


def serve_status_runner():
    peer_module._host_namespace(); backup._security_visibility()
    policy, writer_hash, config, service_hash, runner = _load_policy()
    control_identity = _control_dir(); _client_config(config); _runner_config(runner, False)
    store = journal_module.HostMaintenanceJournal(); session = None; server = None; channel = None; start_attempted = False; sock_identity = None
    try:
        initial = _genesis(store, policy, writer_hash); session = _SessionJournal(True)
        approval.consume_host_approval('runner', config['generation'], writer_hash, policy['pgFencePolicySha256'], policy['ownerPublicKeySha256'])
        if _load_policy()[1:4] != (writer_hash, config, service_hash) or store.snapshot() != initial:
            _fail()
        session.write('intent.json', {'format': 'reader-status-runner-intent/1', 'generation': config['generation'],
                                      'writerPolicySha256': writer_hash, 'runnerPolicySha256': config['runnerPolicySha256'],
                                      'servicePolicySha256': service_hash, 'runnerId': runner['runnerId']})
        # No stale socket is removed automatically. A prior crash requires review.
        try: os.lstat(_SOCKET)
        except FileNotFoundError: pass
        else: _fail()
        if _control_dir() != control_identity: _fail()
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); server.bind(_SOCKET)
        os.chown(_SOCKET, 0, 101); os.chmod(_SOCKET, 0o660)
        st = os.lstat(_SOCKET)
        if not stat.S_ISSOCK(st.st_mode) or st.st_uid != 0 or st.st_gid != 101 or stat.S_IMODE(st.st_mode) != 0o660:
            _fail()
        sock_identity = (st.st_dev, st.st_ino); server.listen(1); server.settimeout(30)
        start_attempted = True
        binding_module._exec(['container', 'start', runner['runnerId']])
        session.write('started.json', {'format': 'reader-status-runner-started/1', 'runnerId': runner['runnerId']})
        _runner_config(runner, True)
        info = binding_module._runner(runner); pid = info[4]; ticks = peer_module._start_ticks(pid)
        conn, _ = server.accept()
        try:
            peer = peer_module.HostPeer(conn, runner['runnerId'], runner['hostUid'], runner['hostGid'], ticks)
            bound = binding_module.open_reviewed_runner_binding(peer, store)
            channel = status_module.StatusChannel(conn, peer, bound, config['profileSha256'], config['generation'])
            channel.serve_one(); channel.serve_one()
        finally:
            if channel is not None: channel.close()
            else: conn.close()
        return {'status': 'physical_fence_unconfigured', 'mayCommit': False, 'mayRelease': False}
    finally:
        if channel is not None and not channel.closed:
            channel.close()
        if server is not None: server.close()
        stop_failed = False
        if start_attempted:
            try:
                _stop(runner)
                if session is not None: session.write('stopped.json', {'format': 'reader-status-runner-stopped/1', 'runnerId': runner['runnerId']})
            except Exception:
                # Preserve all markers. An ExecStopPost attempt or human review is required.
                stop_failed = True
        if sock_identity is not None:
            try:
                now = os.lstat(_SOCKET)
                if (now.st_dev, now.st_ino) == sock_identity and _control_dir() == control_identity:
                    os.unlink(_SOCKET)
            except OSError:
                pass
        if session is not None: session.close()
        store.close()
        if stop_failed:
            raise ReleaseServiceError('Runner stop outcome is unknown; host recovery is required.')


def cleanup_dormant_runner():
    """ExecStopPost can only stop the runner named in an existing intent.

    It cannot remove media, alter database state, restart workloads or release a
    fence. If the host dies before systemd runs cleanup, restart-policy=no and
    later manual review remain mandatory; this is not a physical commit fence.
    """
    peer_module._host_namespace(); backup._security_visibility()
    policy, writer_hash, config, service_hash, runner = _load_policy()
    store = journal_module.HostMaintenanceJournal(); session = None
    try:
        _genesis(store, policy, writer_hash); session = _SessionJournal(False)
        intent = session.read_intent()
        expected = {'format': 'reader-status-runner-intent/1', 'generation': config['generation'],
                    'writerPolicySha256': writer_hash, 'runnerPolicySha256': config['runnerPolicySha256'],
                    'servicePolicySha256': service_hash, 'runnerId': runner['runnerId']}
        if intent != expected: _fail()
        _stop(runner)
        try:
            session.write('stopped.json', {'format': 'reader-status-runner-stopped/1', 'runnerId': runner['runnerId']})
        except FileExistsError:
            pass
    finally:
        if session is not None: session.close()
        store.close()
