#!/usr/bin/python3 -I
"""One bounded PG16 observation. No gate, mutation, or release authority.

All paths, connection parameters and queries are fixed. A root-provisioned
identity file is required but this module does not provision or approve it.
The process, interpreter, driver, root and mount namespace must be trusted.
"""
import json
import os
import re
import socket
import stat
import struct
import sys
import time
import host_hba_backup as backup


class ObservationError(RuntimeError):
    pass


def _fail():
    raise ObservationError('Observation unavailable or incomplete.')


def _id(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid, st.st_nlink)


def _directory(fd, writable_group=None):
    st = os.fstat(fd)
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o7000
            or st.st_mode & 0o002 or st.st_mode & 0o500 != 0o500
            or (writable_group is None and (st.st_gid != 0 or st.st_mode & 0o020))
            or (writable_group is not None and
                (st.st_gid != writable_group or stat.S_IMODE(st.st_mode) != 0o770))
            or not backup._known_xattrs(fd)):
        _fail()
    return st


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            _fail()
        result[key] = value
    return result


def _target():
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fds = []
    try:
        root = os.open('/', flags); fds.append(root)
        root_id = _id(_directory(root)); parent = root; links = []
        for name in ('etc', 'reader-workbench'):
            child = os.open(name, flags, dir_fd=parent); fds.append(child)
            ident = _id(_directory(child)); links.append((parent, name, child, ident))
            parent = child
        fd = os.open('pg-observer.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                     | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent); fds.append(fd)
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_gid != 0
                or st.st_nlink != 1 or stat.S_IMODE(st.st_mode) != 0o600
                or not 0 < st.st_size <= 1024 or not backup._known_xattrs(fd)):
            _fail()
        body = b''
        while len(body) < st.st_size:
            part = os.read(fd, st.st_size - len(body))
            if not part:
                _fail()
            body += part
        final = os.fstat(fd)
        if (os.read(fd, 1) or _id(final) != _id(st) or final.st_size != st.st_size
                or final.st_mtime_ns != st.st_mtime_ns or final.st_ctime_ns != st.st_ctime_ns
                or _id(os.stat('pg-observer.json', dir_fd=parent, follow_symlinks=False)) != _id(st)):
            _fail()
        if (_id(_directory(root)) != root_id or
                _id(os.stat('/', follow_symlinks=False)) != root_id):
            _fail()
        for upper, name, child, ident in links:
            if _id(_directory(child)) != ident or _id(os.stat(name, dir_fd=upper, follow_symlinks=False)) != ident:
                _fail()
        result = json.loads(body.decode('utf-8'), object_pairs_hook=_unique)
        if (not isinstance(result, dict) or set(result) != {'version', 'systemIdentifier', 'databaseOid', 'serverUid', 'serverGid'}
                or type(result['version']) is not int or result['version'] != 1
                or not isinstance(result['systemIdentifier'], str)
                or not re.fullmatch(r'[1-9][0-9]{0,19}', result['systemIdentifier'])
                or int(result['systemIdentifier']) > 18446744073709551615
                or not isinstance(result['databaseOid'], str)
                or not re.fullmatch(r'[1-9][0-9]{0,9}', result['databaseOid'])
                or int(result['databaseOid']) > 4294967295
                or any(type(result[k]) is not int or not 0 < result[k] < 2**32-1 for k in ('serverUid', 'serverGid'))):
            _fail()
        return result
    finally:
        for fd in reversed(fds):
            os.close(fd)


class _SocketPath:
    def __init__(self, target):
        self.fds = []; self.links = []
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            self.root = os.open('/', flags); self.fds.append(self.root)
            self.root_id = _id(_directory(self.root)); parent = self.root
            for name in ('run', 'reader-workbench', 'pg'):
                child = os.open(name, flags, dir_fd=parent); self.fds.append(child)
                group = target['serverGid'] if name == 'pg' else None
                ident = _id(_directory(child, group)); self.links.append((parent, name, child, ident, group))
                parent = child
            self.parent = parent
            st = os.stat('.s.PGSQL.5432', dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISSOCK(st.st_mode) or st.st_uid != target['serverUid'] or st.st_gid != target['serverGid']:
                _fail()
            self.sock_id = _id(st)
            self.check()
        except Exception:
            self.close()
            raise

    def check(self):
        if (_id(_directory(self.root)) != self.root_id or
                _id(os.stat('/', follow_symlinks=False)) != self.root_id):
            _fail()
        for parent, name, child, ident, group in self.links:
            if (_id(_directory(child, group)) != ident or
                    _id(os.stat(name, dir_fd=parent, follow_symlinks=False)) != ident):
                _fail()
        try:
            os.stat('no-password-file', dir_fd=self.links[1][2], follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            _fail()
        if _id(os.stat('.s.PGSQL.5432', dir_fd=self.parent, follow_symlinks=False)) != self.sock_id:
            _fail()

    def close(self):
        for fd in reversed(self.fds):
            os.close(fd)
        self.fds = []


_TYPES = frozenset(('client backend', 'autovacuum launcher', 'autovacuum worker',
                    'background writer', 'checkpointer', 'logical replication launcher',
                    'logical replication worker', 'parallel worker', 'startup',
                    'walreceiver', 'walsender', 'walwriter', 'archiver', 'logger',
                    'background worker'))
_CLIENT_STATES = frozenset(('active', 'idle', 'idle in transaction',
                           'idle in transaction (aborted)', 'fastpath function call'))
_LIMIT = 32


def observe():
    """Return one sample, never a continuous-fence or release assertion."""
    if sys.platform != 'linux' or os.geteuid() != 0:
        _fail()
    target = _target()
    path = _SocketPath(target)
    conn = None
    try:
        # A trusted launcher must also constrain Python/loader startup itself.
        for name in list(os.environ):
            if name.startswith('PG'):
                del os.environ[name]
        import psycopg2
        begin = time.time_ns()
        conn = psycopg2.connect(host='/run/reader-workbench/pg', port=5432,
                                dbname='reader', user='reader_observer', password='',
                                passfile='/run/reader-workbench/no-password-file', sslmode='disable', gssencmode='disable',
                                connect_timeout=3, application_name='reader-observer',
                                options='-c search_path=pg_catalog -c statement_timeout=5000 -c default_transaction_read_only=on')
        peer = socket.fromfd(conn.fileno(), socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            pid, uid, gid = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        finally:
            peer.close()
        if pid <= 0 or uid != target['serverUid'] or gid != target['serverGid']:
            _fail()
        path.check()
        conn.set_session(readonly=True, autocommit=False)
        with conn.cursor() as cur:
            cur.execute("SELECT pg_catalog.current_database(), current_user, (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=pg_catalog.current_database()), (pg_catalog.pg_control_system()).system_identifier::text, pg_catalog.current_setting('server_version_num'), pg_catalog.pg_backend_pid(), pg_catalog.pg_postmaster_start_time()::text, (SELECT backend_start::text FROM pg_catalog.pg_stat_activity WHERE pid=pg_catalog.pg_backend_pid()), (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname=current_user), pg_catalog.pg_has_role(current_user,'pg_read_all_stats','USAGE')")
            row = cur.fetchone()
            if (not row or row[0] != 'reader' or row[1] != 'reader_observer'
                    or row[2] != target['databaseOid'] or row[3] != target['systemIdentifier']
                    or not re.fullmatch(r'16[0-9]{4}', row[4]) or not row[5] or not row[6] or not row[7]
                    or row[8] is not False or row[9] is not True):
                _fail()
            cur.execute("SELECT pid, backend_start::text, datid::text, usesysid::text, backend_type, state FROM pg_catalog.pg_stat_activity ORDER BY pid LIMIT 33")
            sessions = cur.fetchall()
            if len(sessions) > _LIMIT:
                _fail()
            for pid_value, started, db, role, kind, state in sessions:
                if (not isinstance(pid_value, int) or pid_value <= 0 or not started or kind not in _TYPES
                        or (kind == 'client backend' and (state not in _CLIENT_STATES or db is None or role is None))):
                    _fail()
            cur.execute("SELECT transaction::text, prepared::text, d.oid::text, r.oid::text FROM pg_catalog.pg_prepared_xacts p LEFT JOIN pg_catalog.pg_database d ON d.datname=p.database LEFT JOIN pg_catalog.pg_roles r ON r.rolname=p.owner ORDER BY transaction LIMIT 33")
            prepared = cur.fetchall()
            if len(prepared) > _LIMIT or any(any(value is None for value in item) for item in prepared):
                _fail()
        path.check()
        if _target() != target:
            _fail()
        end = time.time_ns()
        if end < begin:
            _fail()
        return {'format': 'reader-host-pg-observation/1', 'systemIdentifier': row[3],
                'databaseOid': row[2], 'serverVersion': row[4], 'postmasterStart': row[6],
                'observerPid': row[5], 'observerBackendStart': row[7],
                'peerPid': pid, 'peerUid': uid, 'peerGid': gid,
                'sampleStartNs': str(begin), 'sampleEndNs': str(end),
                'sessions': [list(item) for item in sessions], 'preparedTransactions': [list(item) for item in prepared],
                'independentAuthorityVerified': False, 'continuousFenceVerified': False,
                'writerQuiescenceVerified': False, 'productionReleaseReady': False}
    finally:
        if conn is not None:
            conn.close()
        path.close()


if __name__ == '__main__':
    if len(sys.argv) != 1:
        print('{"ok":false,"code":"observer_unavailable"}', file=sys.stderr)
        sys.exit(1)
    try:
        print(json.dumps({'ok': True, 'sample': observe()}, separators=(',', ':')))
    except Exception:
        print('{"ok":false,"code":"observer_unavailable"}', file=sys.stderr)
        sys.exit(1)
