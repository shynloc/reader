#!/usr/bin/python3 -I
"""Reviewed Docker PG HBA update. It does not open the production gate.

The installer accepts no path, command, key or SQL from its caller. It is
usable only after separate host approval succeeds and a private journal has
been provisioned. Partial changes are retained for operator reconciliation.
"""
import base64
import fcntl
import hashlib
import json
import os
import re
import select
import stat
import sys
import time

import host_container_hba_snapshot as snapshot
import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_quarantine_approval as approval
import host_release_peer as peer
import host_writer_quarantine as writer


class ContainerPgControlError(RuntimeError):
    pass


def _fail():
    raise ContainerPgControlError('Container PostgreSQL control unavailable or incomplete; preserve the journal.')


def _dir(fd, private=False):
    st = os.fstat(fd)
    attrs = set(os.listxattr(fd))
    backup._known_xattrs(fd)
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_gid != 0
            or st.st_mode & 0o7022 or st.st_mode & 0o500 != 0o500
            or private and stat.S_IMODE(st.st_mode) != 0o700
            or not attrs <= {'security.selinux'}):
        _fail()
    return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid,
            tuple((name, os.getxattr(fd, name)) for name in sorted(attrs)))


class _Journal:
    """A single root-private, fsync'd journal; no recovery or auto-removal."""
    def __init__(self):
        self.fds = []; self.links = []
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            root = os.open('/', flags); self.fds.append(root); self.root = root; self.root_id = _dir(root)
            parent = root
            for name in ('var', 'lib', 'reader-workbench', 'pg-container-fence'):
                child = os.open(name, flags, dir_fd=parent); self.fds.append(child)
                ident = _dir(child, name == 'pg-container-fence')
                self.links.append((parent, name, child, ident)); parent = child
            self.directory = parent; self.mount_id = backup._mount(parent, ('ext4', 'xfs'))
            self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
            self.fds.append(self.lock); item = os.fstat(self.lock)
            if (not stat.S_ISREG(item.st_mode) or item.st_uid != 0 or item.st_gid != 0
                    or stat.S_IMODE(item.st_mode) != 0o600 or item.st_nlink != 1
                    or not backup._known_xattrs(self.lock)):
                _fail()
            self.lock_id = (item.st_dev, item.st_ino, item.st_mode, item.st_uid, item.st_gid, item.st_nlink)
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.check()
            if sorted(os.listdir(parent)) != ['.lock']:
                _fail()
        except Exception:
            self.close(); raise

    def check(self):
        if _dir(self.root) != self.root_id:
            _fail()
        for parent, name, child, ident in self.links:
            linked = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if (_dir(child, name == 'pg-container-fence') != ident
                    or (linked.st_dev, linked.st_ino, linked.st_mode, linked.st_uid, linked.st_gid) != ident[:5]):
                _fail()
        lock = os.fstat(self.lock); linked = os.stat('.lock', dir_fd=self.directory, follow_symlinks=False)
        if ((lock.st_dev, lock.st_ino, lock.st_mode, lock.st_uid, lock.st_gid, lock.st_nlink) != self.lock_id
                or (linked.st_dev, linked.st_ino, linked.st_mode, linked.st_uid, linked.st_gid, linked.st_nlink) != self.lock_id
                or backup._mount(self.directory, ('ext4', 'xfs')) != self.mount_id):
            _fail()

    def put(self, name, raw):
        if name not in ('original.hba', 'original-xattrs.json', 'intent.json', 'installed.json', 'reloaded.json', 'drained.json'):
            _fail()
        self.check()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=self.directory)
        try:
            view = memoryview(raw)
            while view:
                n = os.write(fd, view)
                if n <= 0: _fail()
                view = view[n:]
            item = os.fstat(fd)
            if (not stat.S_ISREG(item.st_mode) or item.st_uid != 0 or item.st_gid != 0
                    or stat.S_IMODE(item.st_mode) != 0o600 or item.st_nlink != 1
                    or not backup._known_xattrs(fd)):
                _fail()
            os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(self.directory); self.check()

    def json(self, name, value):
        self.put(name, (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii'))

    def close(self):
        for fd in reversed(self.fds):
            try: os.close(fd)
            except OSError: pass
        self.fds = []


def _attrs(fd):
    names = set(os.listxattr(fd))
    if not names <= {'security.selinux', 'system.posix_acl_access'}:
        _fail()
    values = {name: os.getxattr(fd, name) for name in sorted(names)}
    if 'security.selinux' in values:
        label = values['security.selinux']
        body = label[:-1] if label.endswith(b'\x00') else label
        if not body or len(label) > 4096 or any(byte < 0x20 or byte > 0x7e for byte in body): _fail()
    return values


def _read(fd, size):
    if not 0 < size <= 131072: _fail()
    os.lseek(fd, 0, os.SEEK_SET); data = bytearray()
    while len(data) < size:
        part = os.read(fd, size - len(data))
        if not part: _fail()
        data.extend(part)
    if os.read(fd, 1): _fail()
    return bytes(data)


def _hba(policy):
    # Local socket is within the pinned PG container; local Docker admin is in
    # the trusted operator boundary. The runner is the only TCP host rule.
    return ('# reader-maintenance-container/1\n'
            'local replication all reject\n'
            'local all reader trust\n'
            'local all all reject\n'
            'host reader reader ' + policy['runnerIPv4'] + '/32 scram-sha-256\n'
            'host replication all 0.0.0.0/0 reject\n'
            'host replication all ::/0 reject\n'
            'host all all 0.0.0.0/0 reject\n'
            'host all all ::/0 reject\n').encode('ascii')


def _psql(policy, sql):
    args = ['exec', '--user', str(policy['hbaUid']) + ':' + str(policy['hbaGid']), policy['containerId'],
            '/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'LC_ALL=C',
            '/usr/local/bin/psql', '-X', '-w', '-q', '-A', '-t', '-F', '|',
            '-v', 'ON_ERROR_STOP=1', '-h', '/var/run/postgresql', '-p', '5432', '-U', 'reader', '-d', 'reader', '-c', sql]
    return docker._exec(args).strip()


def _alive(policy, path, pidfd):
    poll = select.poll(); poll.register(pidfd, select.POLLIN | select.POLLHUP | select.POLLERR)
    if (poll.poll(0) or snapshot._container(policy) != path
            or str(peer._start_ticks(policy['serverPid'])) != policy['serverStartTicks']
            or os.readlink('/proc/%d/ns/pid' % policy['serverPid']) != policy['pidNamespace']
            or os.readlink('/proc/%d/ns/mnt' % policy['serverPid']) != policy['mountNamespace']):
        _fail()


def install_reviewed_container_postgres_quarantine():
    """Install HBA under independently consumed `postgres` approval.

    Current approval infrastructure refuses the observed XFS/LSM topology;
    this entry therefore remains unavailable until it is separately upgraded.
    This does not prove a continuous fence, isolate media, open the gate or
    restore/clear any partial operation.
    """
    if sys.platform != 'linux' or os.geteuid() != 0: _fail()
    peer._host_namespace()
    policy, policy_hash, writer_hash = snapshot._policy(); writer_policy, current_hash = writer._policy()
    if current_hash != writer_hash: _fail()
    raw_binding = approval._read_file('runner-binding.json', 0o600, 4096)
    if hashlib.sha256(raw_binding).hexdigest() != writer_policy['runnerPolicySha256']: _fail()
    binding = docker._policy(json.loads(raw_binding.decode('utf8'), object_pairs_hook=writer._unique))
    if binding['postgresId'] != policy['containerId'] or binding['runnerIPv4'] != policy['runnerIPv4']: _fail()
    runner = docker._exec(['container', 'inspect', '--format', '{{json .State.Running}}', binding['runnerId']]).strip()
    if json.loads(runner) is not False: _fail()
    inspected = snapshot.inspect_reviewed_container_hba()
    if inspected['policySha256'] != policy_hash or inspected['writerPolicySha256'] != writer_hash: _fail()
    path = snapshot._container(policy); pidfd = os.pidfd_open(policy['serverPid'], 0); directory = None; old = None; journal = None
    try:
        _alive(policy, path, pidfd)
        identity = _psql(policy, "SELECT current_database(),current_user,(SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()),(pg_catalog.pg_control_system()).system_identifier::text,pg_catalog.current_setting('server_version_num'),pg_catalog.current_setting('hba_file'),(SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user),(SELECT count(*) FROM pg_catalog.pg_prepared_xacts),extract(epoch FROM pg_catalog.pg_conf_load_time())::text")
        parts = identity.split('|')
        if (len(parts) != 9 or parts[0:4] != ['reader', 'reader', policy['databaseOid'], policy['systemIdentifier']]
                or not re.fullmatch(r'16[0-9]{4}', parts[4]) or parts[5] != '/var/lib/postgresql/data/pg_hba.conf'
                or parts[6:8] != ['t', '0'] or not re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', parts[8])): _fail()
        journal = _Journal()
        approval.consume_host_approval('postgres', policy['generation'], writer_hash, policy_hash, writer_policy['ownerPublicKeySha256'])
        if snapshot._policy() != (policy, policy_hash, writer_hash): _fail()
        if snapshot.inspect_reviewed_container_hba()['hbaSha256'] != policy['hbaSha256']: _fail()
        directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        backup._mount(directory, ('ext4', 'xfs'))
        old = os.open('pg_hba.conf', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
        before = os.fstat(old); original = _read(old, before.st_size); attrs = _attrs(old)
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
                or hashlib.sha256(original).hexdigest() != policy['hbaSha256'] or snapshot._stamp(before) != snapshot._stamp(os.stat('pg_hba.conf', dir_fd=directory, follow_symlinks=False))
                or before.st_uid != policy['hbaUid'] or before.st_gid != policy['hbaGid'] or stat.S_IMODE(before.st_mode) != policy['hbaMode']): _fail()
        journal.put('original.hba', original)
        journal.json('original-xattrs.json', {name:base64.b64encode(value).decode('ascii') for name,value in attrs.items()})
        body = _hba(policy); digest = hashlib.sha256(body).hexdigest()
        journal.json('intent.json', {'format':'reader-container-pg-fence-intent/1','generation':policy['generation'],
            'policySha256':policy_hash,'writerPolicySha256':writer_hash,'originalHbaSha256':policy['hbaSha256'],
            'quarantineHbaSha256':digest,'containerId':policy['containerId'],'serverPid':policy['serverPid']})
        _alive(policy, path, pidfd)
        temp = '.reader-maintenance-' + policy['generation'][:24]
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
        try:
            os.fchown(fd, policy['hbaUid'], policy['hbaGid']); os.fchmod(fd, policy['hbaMode'])
            view = memoryview(body)
            while view:
                count = os.write(fd, view)
                if count <= 0: _fail()
                view = view[count:]
            for name,value in attrs.items(): os.setxattr(fd, name, value)
            item = os.fstat(fd)
            if (item.st_uid != policy['hbaUid'] or item.st_gid != policy['hbaGid'] or stat.S_IMODE(item.st_mode) != policy['hbaMode']
                    or item.st_nlink != 1 or _attrs(fd) != attrs): _fail()
            os.fsync(fd)
        finally:
            os.close(fd)
        _alive(policy, path, pidfd)
        if (snapshot._stamp(os.fstat(old)) != snapshot._stamp(before)
                or snapshot._stamp(os.stat('pg_hba.conf', dir_fd=directory, follow_symlinks=False)) != snapshot._stamp(before)
                or _attrs(old) != attrs or snapshot._policy() != (policy, policy_hash, writer_hash)): _fail()
        os.replace(temp, 'pg_hba.conf', src_dir_fd=directory, dst_dir_fd=directory); os.fsync(directory)
        def installed():
            _alive(policy, path, pidfd)
            fd = os.open('pg_hba.conf', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
            try:
                st = os.fstat(fd)
                inner = os.stat('/proc/%d/root/var/lib/postgresql/data/pg_hba.conf' % policy['serverPid'])
                if (not stat.S_ISREG(st.st_mode) or st.st_uid != policy['hbaUid'] or st.st_gid != policy['hbaGid']
                        or stat.S_IMODE(st.st_mode) != policy['hbaMode'] or st.st_nlink != 1
                        or snapshot._stamp(st) != snapshot._stamp(inner) or _attrs(fd) != attrs or _read(fd, st.st_size) != body): _fail()
            finally: os.close(fd)
        installed(); journal.json('installed.json', {'format':'reader-container-pg-fence-installed/1','hbaSha256':digest})
        if _psql(policy, 'SELECT pg_catalog.pg_reload_conf()') != 't': _fail()
        deadline = time.monotonic() + 10
        while True:
            loaded = _psql(policy, 'SELECT extract(epoch FROM pg_catalog.pg_conf_load_time())::text')
            if not re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', loaded): _fail()
            if loaded != parts[8]: break
            if time.monotonic() >= deadline: _fail()
            time.sleep(0.05)
        if _psql(policy, 'SELECT count(*) FROM pg_catalog.pg_hba_file_rules WHERE error IS NOT NULL') != '0': _fail()
        installed(); journal.json('reloaded.json', {'format':'reader-container-pg-fence-reloaded/1','hbaSha256':digest,'loadedEpoch':loaded})
        sessions = _psql(policy, "SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid<>pg_catalog.pg_backend_pid() AND backend_type IN ('client backend','walsender') ORDER BY pid LIMIT 257")
        pids = sessions.splitlines() if sessions else []
        if len(pids) > 256 or any(not re.fullmatch(r'[1-9][0-9]{0,9}', pid) for pid in pids): _fail()
        for pid in pids:
            installed()
            if _psql(policy, 'SELECT pg_catalog.pg_terminate_backend(' + pid + ',5000)') != 't': _fail()
        if (_psql(policy, "SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE pid<>pg_catalog.pg_backend_pid() AND backend_type IN ('client backend','walsender')") != '0'
                or _psql(policy, 'SELECT count(*) FROM pg_catalog.pg_prepared_xacts') != '0'): _fail()
        installed(); journal.json('drained.json', {'format':'reader-container-pg-fence-drained/1','hbaSha256':digest,'terminatedSessions':len(pids)})
        return {'format':'reader-container-pg-fence-result/1','generation':policy['generation'],'policySha256':policy_hash,
                'writerPolicySha256':writer_hash,'ownerApprovalVerified':True,'hbaInstalled':True,'reloadAcknowledged':True,'sessionsDrained':True,
                'continuousFenceVerified':False,'gateOpened':False,'mayCommit':False,'mayRelease':False}
    except Exception:
        raise ContainerPgControlError('Container PostgreSQL control unavailable or incomplete; preserve the journal.') from None
    finally:
        for fd in (old, directory, pidfd):
            if fd is not None: os.close(fd)
        if journal is not None: journal.close()


def require_live_container_pg_fence(policy, policy_hash, writer_hash):
    """Recheck the installed fixed HBA, its loaded generation and PG identity.

    `policy` must come from the holder's already authenticated policy, not an
    RPC caller. The signed profile and durable maintenance journal must be
    checked separately by that holder. This observation is not by itself a
    production gate or proof of source writer/scheduler quiescence.
    """
    if sys.platform != 'linux' or os.geteuid() != 0: _fail()
    peer._host_namespace()
    body = _hba(policy); digest = hashlib.sha256(body).hexdigest()
    path = snapshot._container(policy); pidfd = os.pidfd_open(policy['serverPid'], 0); directory = None; hba = None
    fds = []
    try:
        _alive(policy, path, pidfd)
        directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        hba = os.open('pg_hba.conf', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
        item = os.fstat(hba); attrs = _attrs(hba)
        if (not stat.S_ISREG(item.st_mode) or item.st_uid != policy['hbaUid'] or item.st_gid != policy['hbaGid']
                or stat.S_IMODE(item.st_mode) != policy['hbaMode'] or item.st_nlink != 1
                or _read(hba, item.st_size) != body
                or snapshot._stamp(item) != snapshot._stamp(os.stat('pg_hba.conf', dir_fd=directory, follow_symlinks=False))
                or snapshot._stamp(item) != snapshot._stamp(os.stat('/proc/%d/root/var/lib/postgresql/data/pg_hba.conf' % policy['serverPid']))): _fail()
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        root = os.open('/', flags); fds.append(root); _dir(root); parent = root
        for name in ('var','lib','reader-workbench','pg-container-fence'):
            child = os.open(name, flags, dir_fd=parent); fds.append(child); _dir(child, name == 'pg-container-fence'); parent = child
        def record(name):
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
            try:
                before = backup._file(fd, 0o600, limit=8192); raw = backup._read(fd, before)
                if (backup._content_id(os.fstat(fd)) != backup._content_id(before)
                        or backup._content_id(os.stat(name, dir_fd=parent, follow_symlinks=False)) != backup._content_id(before)): _fail()
                value = json.loads(raw.decode('ascii'), object_pairs_hook=writer._unique)
                if raw != (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii'): _fail()
                return value
            finally: os.close(fd)
        intent, installed, reloaded, drained = (record(name) for name in ('intent.json','installed.json','reloaded.json','drained.json'))
        if (intent.get('format') != 'reader-container-pg-fence-intent/1' or intent.get('generation') != policy['generation']
                or intent.get('policySha256') != policy_hash or intent.get('writerPolicySha256') != writer_hash
                or intent.get('quarantineHbaSha256') != digest or intent.get('containerId') != policy['containerId']
                or installed != {'format':'reader-container-pg-fence-installed/1','hbaSha256':digest}
                or set(reloaded) != {'format','hbaSha256','loadedEpoch'} or reloaded['format'] != 'reader-container-pg-fence-reloaded/1'
                or reloaded['hbaSha256'] != digest or not re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', reloaded['loadedEpoch'])
                or drained.get('format') != 'reader-container-pg-fence-drained/1' or drained.get('hbaSha256') != digest): _fail()
        query = ("SELECT current_database(),current_user,(SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()),"
                 "(pg_catalog.pg_control_system()).system_identifier::text,extract(epoch FROM pg_catalog.pg_conf_load_time())::text,"
                 "(SELECT count(*) FROM pg_catalog.pg_hba_file_rules WHERE error IS NOT NULL),"
                 "(SELECT count(*) FROM pg_catalog.pg_prepared_xacts)")
        parts = _psql(policy, query).split('|')
        if (len(parts) != 7 or parts[:4] != ['reader','reader',policy['databaseOid'],policy['systemIdentifier']]
                or parts[4] != reloaded['loadedEpoch'] or parts[5:] != ['0','0']): _fail()
        if (_attrs(hba) != attrs or snapshot._stamp(os.fstat(hba)) != snapshot._stamp(item)
                or snapshot._stamp(os.stat('pg_hba.conf', dir_fd=directory, follow_symlinks=False)) != snapshot._stamp(item)): _fail()
        _alive(policy, path, pidfd)
        return {'generation':policy['generation'],'policySha256':policy_hash,'writerPolicySha256':writer_hash,
                'containerId':policy['containerId'],'volumeName':policy['volumeName'],'databaseOid':policy['databaseOid'],
                'systemIdentifier':policy['systemIdentifier'],'hbaSha256':digest,'runnerIPv4':policy['runnerIPv4'],
                'loadedEpoch':reloaded['loadedEpoch'],'gateOpened':False,'mayCommit':False}
    finally:
        for fd in reversed(fds): os.close(fd)
        for fd in (hba, directory, pidfd):
            if fd is not None: os.close(fd)
