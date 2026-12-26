#!/usr/bin/python3 -I
"""Install a persistent, tightly scoped PostgreSQL HBA quarantine.

Host-side building block only. It does not grant a production lease, assert a
complete fence, open the migration gate, release quarantine, restore HBA, start
services, or execute on import. A trusted root controller must install these
fixed modules and provision the policy/journal directories out of band.

Supported topology is intentionally narrow: Linux host root, PostgreSQL 16 in
the same mount/PID namespaces, a root-owned HBA file and a fixed local admin
socket, both hosted on an ext4 HBA mount. The HBA permits root's local peer
superuser and the reviewed runner IPv4; all other local, host and replication
connections are denied. Root administrative access and runner-IP ownership
remain outside this component's isolation guarantee.
"""
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import select
import socket
import stat
import struct
import sys
import time

import host_hba_backup as backup
import host_hba_snapshot as snapshot
import host_maintenance_journal as journal
import host_release_peer as host_peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')


class PostgresFenceError(RuntimeError):
    pass


def _fail():
    raise PostgresFenceError('PostgreSQL quarantine unavailable, incomplete or uncertain.')


def _read_exact(fd, size):
    data = bytearray()
    while len(data) < size:
        part = os.read(fd, size - len(data))
        if not part:
            _fail()
        data.extend(part)
    if os.read(fd, 1):
        _fail()
    return bytes(data)


def _read_policy():
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fds = []
    try:
        root = os.open('/', flags); fds.append(root)
        root_id = writer._identity(writer._safe_dir(root)); parent = root; links = []
        for name in ('etc', 'reader-workbench'):
            child = os.open(name, flags, dir_fd=parent); fds.append(child)
            ident = writer._identity(writer._safe_dir(child)); links.append((parent, name, child, ident)); parent = child
        fd = os.open('pg-fence.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                     | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent); fds.append(fd)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_gid != 0
                or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != 0o600
                or not 0 < before.st_size <= 4096 or os.listxattr(fd)):
            _fail()
        raw = _read_exact(fd, before.st_size)
        if (writer._identity(os.fstat(fd)) != writer._identity(before)
                or writer._identity(os.stat('pg-fence.json', dir_fd=parent, follow_symlinks=False)) != writer._identity(before)):
            _fail()
        for upper, name, child, ident in links:
            if (writer._identity(writer._safe_dir(child)) != ident
                    or writer._identity(os.stat(name, dir_fd=upper, follow_symlinks=False)) != ident):
                _fail()
        if writer._identity(writer._safe_dir(root)) != root_id or writer._identity(os.stat('/', follow_symlinks=False)) != root_id:
            _fail()
        policy = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
        keys = {'version', 'generation', 'systemIdentifier', 'databaseOid', 'originalHbaSha256', 'runnerIPv4'}
        if (type(policy) is not dict or set(policy) != keys or type(policy['version']) is not int or policy['version'] != 1
                or type(policy['generation']) is not str or not _HASH.fullmatch(policy['generation'])
                or type(policy['originalHbaSha256']) is not str or not _HASH.fullmatch(policy['originalHbaSha256'])
                or type(policy['systemIdentifier']) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}', policy['systemIdentifier'])
                or int(policy['systemIdentifier']) > 18446744073709551615
                or type(policy['databaseOid']) is not str or not re.fullmatch(r'[1-9][0-9]{0,9}', policy['databaseOid'])
                or int(policy['databaseOid']) > 4294967295 or type(policy['runnerIPv4']) is not str):
            _fail()
        ip = ipaddress.IPv4Address(policy['runnerIPv4'])
        if str(ip) != policy['runnerIPv4'] or ip.is_unspecified or ip.is_loopback or ip.is_multicast or ip.is_link_local:
            _fail()
        return policy, hashlib.sha256(raw).hexdigest()
    except (OSError, ValueError, UnicodeError, TypeError):
        _fail()
    finally:
        for fd in reversed(fds):
            os.close(fd)


def _hba(policy):
    # No includes, regexes, user-provided identifiers, broad trust or wildcard
    # source addresses. A provisioned PostgreSQL superuser named root must use
    # local peer auth. Existing sessions must be terminated after reload.
    return ('# reader-maintenance-quarantine/1\n'
            'local replication all reject\n'
            'local all root peer\n'
            'local all all reject\n'
            'host reader reader ' + policy['runnerIPv4'] + '/32 scram-sha-256\n'
            'host replication all 0.0.0.0/0 reject\n'
            'host replication all ::/0 reject\n'
            'host all all 0.0.0.0/0 reject\n'
            'host all all ::/0 reject\n').encode('ascii')


class _RecoveryJournal:
    """Fixed, pre-provisioned durable host store; reopening never resumes."""
    def __init__(self):
        self.fds = []; self.links = []
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        try:
            root = os.open('/', flags); self.fds.append(root); self.root = root
            self.root_id = backup._id(backup._dir(root)); parent = root
            for name in ('var', 'lib', 'reader-workbench', 'pg-fence'):
                child = os.open(name, flags, dir_fd=parent); self.fds.append(child)
                ident = backup._id(backup._dir(child, name == 'pg-fence'))
                self.links.append((parent, name, child, ident)); parent = child
            self.directory = parent; self.mount_id = backup._mount(parent)
            self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
                                dir_fd=parent); self.fds.append(self.lock)
            self.lock_id = backup._id(backup._file(self.lock, 0o600, True))
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.check()
            if sorted(os.listdir(parent)) != ['.lock']:
                _fail()
        except Exception:
            self.close()
            raise

    def check(self):
        if backup._id(backup._dir(self.root)) != self.root_id or backup._id(os.stat('/', follow_symlinks=False)) != self.root_id:
            _fail()
        for parent, name, child, ident in self.links:
            if (backup._id(backup._dir(child, name == 'pg-fence')) != ident
                    or backup._id(os.stat(name, dir_fd=parent, follow_symlinks=False)) != ident):
                _fail()
        if (backup._mount(self.directory) != self.mount_id or backup._id(backup._file(self.lock, 0o600, True)) != self.lock_id
                or backup._id(os.stat('.lock', dir_fd=self.directory, follow_symlinks=False)) != self.lock_id):
            _fail()

    def write(self, name, value):
        if name not in ('intent.json', 'installed.json', 'reloaded.json', 'drained.json'):
            _fail()
        self.check()
        body = (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        if len(body) > 4096:
            _fail()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=self.directory)
        try:
            view = memoryview(body)
            while view:
                count = os.write(fd, view)
                if count <= 0:
                    _fail()
                view = view[count:]
            backup._file(fd, 0o600); os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(self.directory); self.check()

    def close(self):
        for fd in reversed(self.fds):
            os.close(fd)
        self.fds = []


def _write_policy(paths, policy, body):
    paths.check()
    if backup._mount(paths.hba, ('ext4',)) != backup._mount(paths.hba_dir, ('ext4',)):
        _fail()
    tmp = '.maintenance-' + policy['generation'][:24] + '.hba'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                 0o600, dir_fd=paths.hba_dir)
    try:
        os.fchown(fd, 0, paths.target['serverGid']); os.fchmod(fd, 0o640)
        view = memoryview(body)
        while view:
            count = os.write(fd, view)
            if count <= 0:
                _fail()
            view = view[count:]
        snapshot._regular(fd, 0, paths.target['serverGid'], 0o640, 131072); os.fsync(fd)
    finally:
        os.close(fd)
    paths.check()
    os.replace(tmp, 'pg_hba.conf', src_dir_fd=paths.hba_dir, dst_dir_fd=paths.hba_dir)
    os.fsync(paths.hba_dir)
    new_fd = os.open('pg_hba.conf', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK | os.O_NOATIME,
                     dir_fd=paths.hba_dir)
    try:
        current = snapshot._regular(new_fd, 0, paths.target['serverGid'], 0o640, 131072)
        if snapshot._read_exact(new_fd, current) != body:
            _fail()
        return {'device': str(current.st_dev), 'inode': str(current.st_ino), 'sha256': hashlib.sha256(body).hexdigest()}
    finally:
        os.close(new_fd)


def _assert_installed(paths, installed, body, pidfd, pid, uid, expected_peer):
    poll = select.poll(); poll.register(pidfd, select.POLLIN | select.POLLHUP | select.POLLERR)
    if poll.poll(0) or snapshot._peer_identity(pid, uid) != expected_peer:
        _fail()
    if (snapshot._id(snapshot._directory(paths.root)) != paths.root_id
            or snapshot._id(os.stat('/', follow_symlinks=False)) != paths.root_id):
        _fail()
    for upper, name, child, group, ident in paths.links:
        if (snapshot._id(snapshot._directory(child, group)) != ident
                or snapshot._id(os.stat(name, dir_fd=upper, follow_symlinks=False)) != ident):
            _fail()
    if (snapshot._content_id(snapshot._regular(paths.config_fd, 0, 0, 0o600, 1024)) != paths.config_id
            or snapshot._content_id(os.stat('pg-observer.json', dir_fd=paths.config_dir, follow_symlinks=False)) != paths.config_id
            or snapshot._read_exact(paths.config_fd, os.fstat(paths.config_fd)) != paths.config_raw
            or snapshot._id(os.stat('.s.PGSQL.5432', dir_fd=paths.pg_dir, follow_symlinks=False)) != paths.sock_id):
        _fail()
    fd = os.open('pg_hba.conf', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK | os.O_NOATIME,
                 dir_fd=paths.hba_dir)
    try:
        item = snapshot._regular(fd, 0, paths.target['serverGid'], 0o640, 131072)
        if (str(item.st_dev) != installed['device'] or str(item.st_ino) != installed['inode']
                or snapshot._read_exact(fd, item) != body
                or snapshot._content_id(os.stat('pg_hba.conf', dir_fd=paths.hba_dir, follow_symlinks=False)) != snapshot._content_id(item)):
            _fail()
    finally:
        os.close(fd)
    if poll.poll(0):
        _fail()


def install_reviewed_postgres_quarantine():
    """Constrain new connections and terminate existing client/replication sessions.

    This is not a gate opener. The root admin role remains capable of writes;
    source-IP authentication alone does not bind a container or prevent an
    already privileged local process. Other sockets, prepared transactions,
    persisted mount placement, Docker administration, media and independent
    authorization must be separately controlled. A crash can leave any partial
    stage: never automatically restore or retry; inspect the durable journal.
    """
    host_peer._host_namespace(); backup._security_visibility()
    if any(name.startswith('PG') for name in os.environ):
        _fail()
    config, config_hash = _read_policy(); writer_config, writer_hash = writer._policy()
    if writer_config['generation'] != config['generation'] or writer_config['pgFencePolicySha256'] != config_hash:
        _fail()
    records = journal.HostMaintenanceJournal(); recovery = None; paths = None; connection = None; pidfd = None
    try:
        genesis = records.snapshot()
        if (len(genesis) != 1 or genesis[0]['state'] != 'PREPARING'
                or genesis[0]['generation'] != config['generation'] or genesis[0]['evidence'] != writer_hash):
            _fail()
        recovery = _RecoveryJournal()
        first = snapshot.snapshot()
        if (first['systemIdentifier'] != config['systemIdentifier'] or first['databaseOid'] != config['databaseOid']
                or first['hbaSha256'] != config['originalHbaSha256']):
            _fail()
        paths = snapshot._Paths()
        if (paths.target['systemIdentifier'] != config['systemIdentifier'] or paths.target['databaseOid'] != config['databaseOid']
                or hashlib.sha256(paths.hba_bytes).hexdigest() != config['originalHbaSha256']):
            _fail()
        backup._mount(paths.hba, ('ext4',)); backup._mount(paths.hba_dir, ('ext4',))
        pid = first['postmasterPid']; pidfd = os.pidfd_open(pid, 0)
        expected_peer = snapshot._peer_identity(pid, paths.target['serverUid'])
        if str(expected_peer[0][1]) != first['postmasterStartTicks']:
            _fail()
        import psycopg2
        connection = psycopg2.connect(host='/run/reader-workbench/pg', port=5432, dbname='reader', user='root',
                                      password='', passfile='/run/reader-workbench/no-password-file',
                                      sslmode='disable', gssencmode='disable', connect_timeout=3,
                                      application_name='reader-maintenance-admin',
                                      options='-c search_path=pg_catalog -c statement_timeout=10000')
        peer = socket.fromfd(connection.fileno(), socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            peer_pid, uid, gid = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        finally:
            peer.close()
        if (peer_pid != pid or uid != paths.target['serverUid'] or gid != paths.target['serverGid']
                or snapshot._peer_identity(pid, uid) != expected_peer):
            _fail()
        connection.autocommit = True
        with connection.cursor() as cursor:
            cursor.execute("SELECT current_database(),current_user,(SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()),(pg_catalog.pg_control_system()).system_identifier::text,pg_catalog.current_setting('server_version_num'),pg_catalog.current_setting('hba_file'),pg_catalog.pg_backend_pid(),(SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user),pg_catalog.pg_conf_load_time()::text")
            server = cursor.fetchone()
            if (not server or server[0] != 'reader' or server[1] != 'root' or server[2] != config['databaseOid']
                    or server[3] != config['systemIdentifier'] or not re.fullmatch(r'16[0-9]{4}', server[4])
                    or server[5] != '/run/reader-workbench/hba/pg_hba.conf' or server[7] is not True):
                _fail()
            cursor.execute('SELECT count(*) FROM pg_catalog.pg_prepared_xacts')
            if cursor.fetchone()[0] != 0:
                _fail()
            result = backup.backup()
            if result.get('backupWritten') is not True or result.get('backupSha256') != config['originalHbaSha256']:
                _fail()
            if _read_policy()[1] != config_hash or writer._policy()[1] != writer_hash or records.snapshot() != genesis:
                _fail()
            import host_quarantine_approval as approval
            approval.consume_host_approval('postgres', config['generation'], writer_hash, config_hash, writer_config['ownerPublicKeySha256'])
            if _read_policy()[1] != config_hash or writer._policy()[1] != writer_hash or records.snapshot() != genesis:
                _fail()
            body = _hba(config); new_hash = hashlib.sha256(body).hexdigest()
            intent = {'format': 'reader-pg-fence-intent/1', 'generation': config['generation'],
                      'policySha256': config_hash, 'writerPolicySha256': writer_hash,
                      'systemIdentifier': config['systemIdentifier'], 'databaseOid': config['databaseOid'],
                      'originalHbaSha256': config['originalHbaSha256'], 'quarantineHbaSha256': new_hash,
                      'postmasterPid': pid, 'postmasterStartTicks': first['postmasterStartTicks']}
            recovery.write('intent.json', intent)
            installed = _write_policy(paths, config, body)
            recovery.write('installed.json', {'format': 'reader-pg-fence-installed/1', **installed})
            _assert_installed(paths, installed, body, pidfd, pid, uid, expected_peer)
            cursor.execute('SELECT pg_catalog.pg_reload_conf()')
            if cursor.fetchone()[0] is not True:
                _fail()
            deadline = time.monotonic() + 10
            while True:
                cursor.execute('SELECT pg_catalog.pg_conf_load_time()::text')
                if cursor.fetchone()[0] != server[8]:
                    break
                if time.monotonic() >= deadline:
                    _fail()
                time.sleep(0.05)
            cursor.execute('SELECT count(*) FROM pg_catalog.pg_hba_file_rules WHERE error IS NOT NULL')
            if cursor.fetchone()[0] != 0:
                _fail()
            _assert_installed(paths, installed, body, pidfd, pid, uid, expected_peer)
            recovery.write('reloaded.json', {'format': 'reader-pg-fence-reloaded/1', 'hbaSha256': new_hash})
            cursor.execute("SELECT pid FROM pg_catalog.pg_stat_activity WHERE pid <> pg_catalog.pg_backend_pid() AND backend_type IN ('client backend','walsender') ORDER BY pid LIMIT 257")
            backends = cursor.fetchall()
            if len(backends) > 256:
                _fail()
            for (backend,) in backends:
                cursor.execute('SELECT pg_catalog.pg_terminate_backend(%s, 5000)', (backend,))
                if cursor.fetchone()[0] is not True:
                    _fail()
            cursor.execute("SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE pid <> pg_catalog.pg_backend_pid() AND backend_type IN ('client backend','walsender')")
            if cursor.fetchone()[0] != 0:
                _fail()
            cursor.execute('SELECT count(*) FROM pg_catalog.pg_prepared_xacts')
            if cursor.fetchone()[0] != 0:
                _fail()
            _assert_installed(paths, installed, body, pidfd, pid, uid, expected_peer)
            if _read_policy()[1] != config_hash or writer._policy()[1] != writer_hash:
                _fail()
            recovery.write('drained.json', {'format': 'reader-pg-fence-drained/1', 'hbaSha256': new_hash,
                                           'terminatedSessions': len(backends)})
        return {'format': 'reader-pg-fence-result/1', 'generation': config['generation'],
                'policySha256': config_hash, 'writerPolicySha256': writer_hash,
                'hbaInstalled': True, 'reloadAcknowledged': True,
                'sessionsDrained': True, 'postgresHostPathPinned': True,
                'ownerApprovalVerified': True, 'administratorControlled': False,
                'runnerSourceBoundToContainer': False, 'mediaFenceVerified': False,
                'continuousFenceVerified': False, 'gateOpened': False, 'mayCommit': False,
                'mayRelease': False}
    finally:
        if connection is not None:
            connection.close()
        if pidfd is not None:
            os.close(pidfd)
        if paths is not None:
            paths.close()
        if recovery is not None:
            recovery.close()
        records.close()
