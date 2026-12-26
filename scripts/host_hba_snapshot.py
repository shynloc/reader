#!/usr/bin/python3 -I
"""Read one fixed root-controlled HBA file; never reload, authorize or release.

This deliberately accepts only a small topology with no external HBA files.
It does not prove which rules the server has loaded or a continuous fence.
"""
import sys
sys.dont_write_bytecode = True

import hashlib
import json
import os
import re
import select
import socket
import stat
import struct
import time


class SnapshotError(RuntimeError):
    pass


def _fail():
    raise SnapshotError('HBA snapshot unavailable or unsupported.')


def _id(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid, st.st_nlink)


def _content_id(st):
    return (*_id(st), st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def _hba_id(st):
    return (*_content_id(st), st.st_atime_ns)


def _directory(fd, group=None):
    st = os.fstat(fd)
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o7000
            or st.st_mode & 0o002 or st.st_mode & 0o500 != 0o500
            or (group is None and (st.st_gid != 0 or st.st_mode & 0o020))
            or (group is not None and (st.st_gid != group or stat.S_IMODE(st.st_mode) != 0o770))
            or os.listxattr(fd)):
        _fail()
    return st


def _regular(fd, uid, gid, mode, limit):
    st = os.fstat(fd)
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != uid or st.st_gid != gid
            or st.st_nlink != 1 or stat.S_IMODE(st.st_mode) != mode
            or not 0 < st.st_size <= limit or os.listxattr(fd)):
        _fail()
    return st


def _read_exact(fd, before):
    os.lseek(fd, 0, os.SEEK_SET)
    body = bytearray()
    while len(body) < before.st_size:
        part = os.read(fd, before.st_size - len(body))
        if not part: _fail()
        body.extend(part)
    if os.read(fd, 1): _fail()
    return bytes(body)


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result: _fail()
        result[key] = value
    return result


class _Paths:
    def __init__(self):
        self.fds = []; self.links = []
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        try:
            self.root = os.open('/', flags); self.fds.append(self.root)
            self.root_id = _id(_directory(self.root))
            etc = self._open_dir(self.root, 'etc', flags)
            config_dir = self._open_dir(etc, 'reader-workbench', flags)
            config = os.open('pg-observer.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                             | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=config_dir); self.fds.append(config)
            before = _regular(config, 0, 0, 0o600, 1024)
            raw = _read_exact(config, before)
            if (_content_id(_regular(config, 0, 0, 0o600, 1024)) != _content_id(before)
                    or _content_id(os.stat('pg-observer.json', dir_fd=config_dir, follow_symlinks=False)) != _content_id(before)):
                _fail()
            self.config_fd = config; self.config_dir = config_dir; self.config_id = _content_id(before); self.config_raw = raw
            target = json.loads(raw.decode('utf8'), object_pairs_hook=_unique)
            if (type(target) is not dict or set(target) != {'version', 'systemIdentifier', 'databaseOid', 'serverUid', 'serverGid'}
                    or type(target['version']) is not int or target['version'] != 1
                    or type(target['systemIdentifier']) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}', target['systemIdentifier'])
                    or int(target['systemIdentifier']) > 18446744073709551615
                    or type(target['databaseOid']) is not str or not re.fullmatch(r'[1-9][0-9]{0,9}', target['databaseOid'])
                    or int(target['databaseOid']) > 4294967295
                    or any(type(target[key]) is not int or not 0 < target[key] < 2**32-1 for key in ('serverUid', 'serverGid'))):
                _fail()
            self.target = target
            run = self._open_dir(self.root, 'run', flags)
            workbench = self._open_dir(run, 'reader-workbench', flags)
            self.workbench = workbench
            self.pg_dir = self._open_dir(workbench, 'pg', flags, target['serverGid'])
            self.hba_dir = self._open_dir(workbench, 'hba', flags)
            sock = os.stat('.s.PGSQL.5432', dir_fd=self.pg_dir, follow_symlinks=False)
            if not stat.S_ISSOCK(sock.st_mode) or sock.st_uid != target['serverUid'] or sock.st_gid != target['serverGid']:
                _fail()
            self.sock_id = _id(sock)
            if not hasattr(os, 'O_NOATIME'): _fail()
            self.hba = os.open('pg_hba.conf', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NOATIME
                               | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=self.hba_dir); self.fds.append(self.hba)
            self.hba_stat = _regular(self.hba, 0, target['serverGid'], 0o640, 131072)
            self.hba_bytes = _read_exact(self.hba, self.hba_stat)
            _topology(self.hba_bytes)
            self.check()
        except Exception:
            self.close(); raise

    def _open_dir(self, parent, name, flags, group=None):
        child = os.open(name, flags, dir_fd=parent); self.fds.append(child)
        ident = _id(_directory(child, group)); self.links.append((parent, name, child, group, ident))
        return child

    def check(self):
        if (_id(_directory(self.root)) != self.root_id or
                _id(os.stat('/', follow_symlinks=False)) != self.root_id): _fail()
        for parent, name, child, group, ident in self.links:
            if (_id(_directory(child, group)) != ident
                    or _id(os.stat(name, dir_fd=parent, follow_symlinks=False)) != ident): _fail()
        if (_content_id(_regular(self.config_fd, 0, 0, 0o600, 1024)) != self.config_id
                or _content_id(os.stat('pg-observer.json', dir_fd=self.config_dir, follow_symlinks=False)) != self.config_id
                or _read_exact(self.config_fd, os.fstat(self.config_fd)) != self.config_raw): _fail()
        if _id(os.stat('.s.PGSQL.5432', dir_fd=self.pg_dir, follow_symlinks=False)) != self.sock_id: _fail()
        try:
            os.stat('no-password-file', dir_fd=self.workbench, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            _fail()
        if (_hba_id(_regular(self.hba, 0, self.target['serverGid'], 0o640, 131072)) != _hba_id(self.hba_stat)
                or _hba_id(os.stat('pg_hba.conf', dir_fd=self.hba_dir, follow_symlinks=False)) != _hba_id(self.hba_stat)
                or _read_exact(self.hba, self.hba_stat) != self.hba_bytes): _fail()

    def close(self):
        for fd in reversed(self.fds): os.close(fd)
        self.fds = []


def _topology(body):
    # PG supports @file lists, includes and continued/quoted lines. Rather than
    # approximate its lexer, refuse all of these even in comments.
    if any(c in body for c in (b'@', b'\\', b'"', b'\x00', b'\r')):
        _fail()
    if any(c not in (9, 10) and not 32 <= c <= 126 for c in body): _fail()
    permitted = {b'local', b'host', b'hostssl', b'hostnossl', b'hostgssenc', b'hostnogssenc'}
    for line in body.split(b'\n'):
        line = line.strip()
        if not line or line.startswith(b'#'): continue
        if line.split(None, 1)[0] not in permitted: _fail()


def _process(pid):
    # Parse Linux /proc stat after the final ')' so spaces in comm are harmless.
    with open('/proc/%d/stat' % pid, 'rb') as stream:
        raw = stream.read(4097)
    if len(raw) > 4096 or b') ' not in raw: _fail()
    fields = raw.rsplit(b') ', 1)[1].split()
    if len(fields) < 20: _fail()
    return int(fields[1]), int(fields[19])


def _peer_identity(pid, uid):
    if pid <= 0 or os.stat('/proc/%d' % pid).st_uid != uid: _fail()
    ns = []
    for kind in ('mnt', 'pid'):
        own = os.stat('/proc/self/ns/' + kind); peer = os.stat('/proc/%d/ns/%s' % (pid, kind))
        if (own.st_dev, own.st_ino) != (peer.st_dev, peer.st_ino): _fail()
        ns.append((peer.st_dev, peer.st_ino))
    peer_root = os.stat('/proc/%d/root' % pid); root = os.stat('/')
    if (peer_root.st_dev, peer_root.st_ino) != (root.st_dev, root.st_ino): _fail()
    return (_process(pid), tuple(ns), (peer_root.st_dev, peer_root.st_ino))


def snapshot():
    if sys.platform != 'linux' or os.geteuid() != 0 or not hasattr(os, 'pidfd_open'):
        _fail()
    begin = time.time_ns()
    paths = _Paths(); conn = None; pidfd = None
    try:
        for name in list(os.environ):
            if name.startswith('PG'): del os.environ[name]
        import psycopg2
        conn = psycopg2.connect(host='/run/reader-workbench/pg', port=5432, dbname='reader',
                                user='reader_observer', password='', passfile='/run/reader-workbench/no-password-file',
                                sslmode='disable', gssencmode='disable', connect_timeout=3,
                                application_name='reader-hba-snapshot',
                                options='-c search_path=pg_catalog -c statement_timeout=5000 -c default_transaction_read_only=on')
        peer = socket.fromfd(conn.fileno(), socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            pid, uid, gid = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        finally:
            peer.close()
        if uid != paths.target['serverUid'] or gid != paths.target['serverGid']: _fail()
        pidfd = os.pidfd_open(pid, 0)
        initial_peer = _peer_identity(pid, uid)
        poll = select.poll(); poll.register(pidfd, select.POLLIN | select.POLLHUP | select.POLLERR)
        if poll.poll(0): _fail()
        conn.set_session(readonly=True, autocommit=False)
        query = "SELECT pg_catalog.current_database(), current_user, (SELECT oid::pg_catalog.text FROM pg_catalog.pg_database WHERE datname OPERATOR(pg_catalog.=) pg_catalog.current_database()), (pg_catalog.pg_control_system()).system_identifier::pg_catalog.text, pg_catalog.current_setting('server_version_num'), pg_catalog.current_setting('hba_file'), pg_catalog.pg_postmaster_start_time()::pg_catalog.text, pg_catalog.pg_backend_pid(), (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) current_user), pg_catalog.pg_has_role(current_user,'pg_read_all_settings','USAGE')"
        with conn.cursor() as cur:
            cur.execute(query); first = cur.fetchone()
            if (not first or first[0] != 'reader' or first[1] != 'reader_observer'
                    or first[2] != paths.target['databaseOid'] or first[3] != paths.target['systemIdentifier']
                    or not re.fullmatch(r'16[0-9]{4}', first[4])
                    or first[5] != '/run/reader-workbench/hba/pg_hba.conf'
                    or not first[6] or type(first[7]) is not int or first[7] <= 0
                    or first[8] is not False or first[9] is not True): _fail()
            backend = _process(first[7])
            if backend[0] != pid or os.stat('/proc/%d' % first[7]).st_uid != uid: _fail()
            paths.check()
            peer_file = os.stat('/proc/%d/root/run/reader-workbench/hba/pg_hba.conf' % pid, follow_symlinks=False)
            if _hba_id(peer_file) != _hba_id(paths.hba_stat): _fail()
            cur.execute(query); second = cur.fetchone()
            if first != second or _process(first[7]) != backend: _fail()
        paths.check()
        if _peer_identity(pid, uid) != initial_peer or poll.poll(0): _fail()
        end = time.time_ns()
        if end < begin: _fail()
        st = paths.hba_stat
        return {'format': 'reader-host-hba-snapshot/1', 'systemIdentifier': first[3], 'databaseOid': first[2],
                'serverVersion': first[4], 'postmasterStart': first[6], 'postmasterPid': pid,
                'postmasterUid': uid, 'postmasterGid': gid, 'postmasterStartTicks': str(initial_peer[0][1]), 'backendPid': first[7],
                'hbaSha256': hashlib.sha256(paths.hba_bytes).hexdigest(), 'hbaBytes': len(paths.hba_bytes),
                'fileDevice': str(st.st_dev), 'fileInode': str(st.st_ino), 'fileUid': st.st_uid, 'fileGid': st.st_gid,
                'fileMode': '0640', 'fileAtimeNs': str(st.st_atime_ns), 'fileMtimeNs': str(st.st_mtime_ns), 'fileCtimeNs': str(st.st_ctime_ns),
                'peerFileIdentityMatched': True, 'externalHbaFiles': False, 'hbaSyntaxValidated': False, 'loadedRulesVerified': False,
                'externalAuthDependenciesVerified': False, 'continuousFenceVerified': False,
                'independentAuthorityVerified': False, 'productionReleaseReady': False,
                'sampleStartNs': str(begin), 'sampleEndNs': str(end)}
    finally:
        if pidfd is not None: os.close(pidfd)
        if conn is not None: conn.close()
        paths.close()


if __name__ == '__main__':
    if len(sys.argv) != 1:
        print('{"ok":false,"code":"hba_snapshot_unavailable"}', file=sys.stderr); sys.exit(1)
    try:
        print(json.dumps({'ok': True, 'snapshot': snapshot()}, separators=(',', ':')))
    except Exception:
        print('{"ok":false,"code":"hba_snapshot_unavailable"}', file=sys.stderr); sys.exit(1)
