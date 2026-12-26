"""Standalone Linux host journal. It grants no authority and controls no fence.

Provisioning, anchoring, reconciliation and release are deliberately absent.
The fixed directory and genesis must already exist; missing state fails closed.
"""
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import host_hba_backup as backup


class JournalError(RuntimeError):
    pass


_HEX = re.compile(r'^[0-9a-f]{64}$')
_NAME = re.compile(r'^[0-9]{8}\.json$')
_STEPS = {
    'PREPARING': {'FENCE_ACTIVE'},
    'FENCE_ACTIVE': {'COMMIT_PENDING'},
    'COMMIT_PENDING': {'COMMIT_CONFIRMED', 'RECONCILIATION_REQUIRED'},
    'RECONCILIATION_REQUIRED': {'COMMIT_CONFIRMED'},
    'COMMIT_CONFIRMED': {'RELEASE_READY'},
    'RELEASE_READY': {'RELEASED'},
    'RELEASED': set(),
}
_MAX_RECORDS = 10000


def _fail():
    raise JournalError('Maintenance journal unavailable, invalid or uncertain.')


def _directory(fd, private=False):
    st = os.fstat(fd)
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_gid != 0
            or st.st_mode & 0o7022 or st.st_mode & 0o500 != 0o500
            or (private and stat.S_IMODE(st.st_mode) != 0o700)
            or not backup._known_xattrs(fd)):
        _fail()
    return st


def _file(fd, allow_empty=False):
    st = os.fstat(fd)
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_gid != 0
            or st.st_nlink != 1 or stat.S_IMODE(st.st_mode) != 0o600
            or st.st_size > 4096 or (not allow_empty and st.st_size == 0)
            or not backup._known_xattrs(fd)):
        _fail()
    return st


def _identity(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid, st.st_nlink)


def _content_identity(st):
    return (*_identity(st), st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def _encoded(record):
    return (json.dumps(record, sort_keys=True, separators=(',', ':'),
                       ensure_ascii=True) + '\n').encode('ascii')


def _unique(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            _fail()
        obj[key] = value
    return obj


class HostMaintenanceJournal:
    """Open the fixed, already provisioned store and exclusively lock it.

    The caller is trusted host-controller code, not an RPC or user boundary.
    Recovered records are evidence only; reopening never resumes or releases.
    Instances must not cross fork boundaries or be shared between threads.
    """
    def __init__(self):
        if sys.platform != 'linux' or os.geteuid() != 0:
            _fail()
        self._fds = []
        self._links = []
        self._failed = False
        self._pid = os.getpid()
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            root = os.open('/', flags)
            self._fds.append(root)
            self._root = root
            self._root_id = _identity(_directory(root))
            parent = root
            for name in ('var', 'lib', 'reader-workbench', 'maintenance-journal'):
                child = os.open(name, flags, dir_fd=parent)
                self._fds.append(child)
                initial = _identity(_directory(child, name == 'maintenance-journal'))
                self._links.append((parent, name, child, initial))
                parent = child
            self._dir = parent
            self._mount = backup._mount(parent, ('ext4', 'xfs'))
            self._lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                                 | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent)
            self._fds.append(self._lock)
            self._lock_id = _identity(_file(self._lock, True))
            fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self._check_paths()
            self._records = self._read_records()
            self._check_paths()
        except Exception as exc:
            self.close()
            if isinstance(exc, JournalError):
                raise
            raise JournalError('Maintenance journal unavailable, invalid or uncertain.') from exc

    def _check_paths(self):
        if self._pid != os.getpid() or self._failed or not self._fds or backup._mount(self._dir, ('ext4', 'xfs')) != self._mount:
            _fail()
        if (_identity(_directory(self._root)) != self._root_id
                or _identity(os.stat('/', follow_symlinks=False)) != self._root_id):
            _fail()
        for parent, name, child, initial in self._links:
            if (_identity(_directory(child, name == 'maintenance-journal')) != initial
                    or _identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) != initial):
                _fail()
        if (_identity(_file(self._lock, True)) != self._lock_id
                or _identity(os.stat('.lock', dir_fd=self._dir, follow_symlinks=False)) != self._lock_id):
            _fail()

    def _read_records(self):
        names = os.listdir(self._dir)
        initial_names = sorted(names)
        if '.lock' not in names or len(names) < 2 or len(names) > _MAX_RECORDS + 1:
            _fail()
        names.remove('.lock')
        names.sort()
        records = []
        previous = '0' * 64
        generation = None
        for number, name in enumerate(names, 1):
            if not _NAME.fullmatch(name) or name != f'{number:08d}.json':
                _fail()
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                         | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=self._dir)
            try:
                before = _file(fd)
                data = b''
                while len(data) < before.st_size:
                    chunk = os.read(fd, before.st_size - len(data))
                    if not chunk:
                        _fail()
                    data += chunk
                if (os.read(fd, 1) or _content_identity(_file(fd)) != _content_identity(before)
                        or _content_identity(os.stat(name, dir_fd=self._dir, follow_symlinks=False)) != _content_identity(before)):
                    _fail()
            finally:
                os.close(fd)
            item = json.loads(data.decode('ascii'), object_pairs_hook=_unique)
            if (not isinstance(item, dict) or set(item) != {'version', 'sequence', 'generation', 'state', 'previous', 'evidence'}
                    or type(item['version']) is not int or item['version'] != 1
                    or type(item['sequence']) is not int or item['sequence'] != number
                    or not isinstance(item['generation'], str) or not _HEX.fullmatch(item['generation'])
                    or not isinstance(item['evidence'], str) or not _HEX.fullmatch(item['evidence'])
                    or item['previous'] != previous or item['state'] not in _STEPS
                    or _encoded(item) != data):
                _fail()
            if number == 1:
                if item['state'] != 'PREPARING':
                    _fail()
                generation = item['generation']
            elif item['generation'] != generation or item['state'] not in _STEPS[records[-1]['state']]:
                _fail()
            records.append(item)
            previous = hashlib.sha256(data).hexdigest()
        if sorted(os.listdir(self._dir)) != initial_names:
            _fail()
        return records

    def snapshot(self):
        """Re-read and return records. This does not assert a live fence."""
        try:
            self._check_paths()
            records = self._read_records()
            if records != self._records:
                _fail()
            self._check_paths()
            return tuple(dict(record) for record in records)
        except Exception as exc:
            self._failed = True
            if isinstance(exc, JournalError):
                raise
            raise JournalError('Maintenance journal unavailable, invalid or uncertain.') from exc

    def append(self, state, evidence):
        """Record an allowed state and fixed-length digest, never perform it."""
        try:
            current = self.snapshot()
            if (not isinstance(state, str) or state not in _STEPS[current[-1]['state']]
                    or not isinstance(evidence, str) or not _HEX.fullmatch(evidence)
                    or len(current) >= _MAX_RECORDS):
                _fail()
            record = {'version': 1, 'sequence': len(current) + 1,
                      'generation': current[0]['generation'], 'state': state,
                      'previous': hashlib.sha256(_encoded(current[-1])).hexdigest(),
                      'evidence': evidence}
            data = _encoded(record)
            name = f'{record["sequence"]:08d}.json'
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                         | os.O_CLOEXEC, 0o600, dir_fd=self._dir)
            try:
                view = memoryview(data)
                while view:
                    count = os.write(fd, view)
                    if count <= 0:
                        _fail()
                    view = view[count:]
                _file(fd)
                os.fsync(fd)
            finally:
                os.close(fd)
            os.fsync(self._dir)
            self._check_paths()
            records = self._read_records()
            if records != [*current, record]:
                _fail()
            self._check_paths()
            self._records = records
            return dict(record)
        except Exception as exc:
            self._failed = True
            if isinstance(exc, JournalError):
                raise
            raise JournalError('Maintenance journal unavailable, invalid or uncertain.') from exc

    def close(self):
        for fd in reversed(self._fds):
            os.close(fd)
        self._fds = []

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()
