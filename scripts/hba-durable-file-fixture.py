"""Root-only *synthetic fixture*, never a production HBA controller.

All paths and data are generated here in a fresh /tmp directory. The marker
`synthetic-probes` represents a simulated test event, not a PostgreSQL probe.
No live reload, connection probe, fence, service control or COMMIT reconciliation
is implemented. It must not be imported into a production release bundle.
"""
import fcntl
import hashlib
import os
import secrets
import stat
import tempfile

ORIGINAL = b"# synthetic fixture only\nlocal all all reject\nhost all all 0.0.0.0/0 reject\n"
GATE = (b"# synthetic fixture only\nlocal all fixture_admin trust\n"
        b"host reader reader 192.0.2.12/32 scram-sha-256\n"
        b"local all all reject\nhost all all 0.0.0.0/0 reject\n"
        b"host all all ::/0 reject\n")


def _sha(value):
    return hashlib.sha256(value).hexdigest().encode("ascii")


def _regular(fd, uid=0, gid=0, mode=0o600):
    s = os.fstat(fd)
    if not (stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and s.st_uid == uid
            and s.st_gid == gid and stat.S_IMODE(s.st_mode) == mode
            and 0 < s.st_size <= 131072):
        raise RuntimeError("fixture file identity refused")
    # Reject unsupported, inaccessible, or present ACL/xattr rather than lose it.
    if os.listxattr(fd):
        raise RuntimeError("fixture ACL/xattr refused")
    return s


def _read(directory, name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
    try:
        s = _regular(fd)
        data = bytearray()
        while len(data) < s.st_size:
            chunk = os.read(fd, s.st_size - len(data))
            if not chunk:
                raise RuntimeError("fixture short read")
            data.extend(chunk)
        if os.fstat(fd).st_size != s.st_size:
            raise RuntimeError("fixture changed while reading")
        return bytes(data)
    finally:
        os.close(fd)


def _write_exclusive(directory, name, data):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                 0o600, dir_fd=directory)
    try:
        view = memoryview(data)
        while view:
            count = os.write(fd, view)
            if count <= 0:
                raise RuntimeError("fixture short write")
            view = view[count:]
        _regular(fd)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.fsync(directory)


def _confirm(directory, name, expected):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
    try:
        before = _regular(fd)
        os.fsync(fd)
        actual = bytearray()
        while len(actual) < before.st_size:
            chunk = os.read(fd, before.st_size - len(actual))
            if not chunk:
                raise RuntimeError('fixture confirmation short read')
            actual.extend(chunk)
        after = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if (bytes(actual) != expected or not stat.S_ISREG(after.st_mode)
                or (after.st_dev, after.st_ino) != (before.st_dev, before.st_ino)):
            raise RuntimeError('fixture confirmation changed')
    finally:
        os.close(fd)
    os.fsync(directory)


class SyntheticHbaFixture:
    """Owns one random, synthetic root; every uncertain state remains held."""

    def __init__(self):
        if os.name != "posix" or os.geteuid() != 0 or os.path.realpath('/tmp') != '/tmp':
            raise RuntimeError("requires root and the real /tmp")
        tmp = os.stat('/tmp', follow_symlinks=False)
        if not (stat.S_ISDIR(tmp.st_mode) and tmp.st_uid == 0 and tmp.st_mode & stat.S_ISVTX):
            raise RuntimeError("unsafe /tmp")
        self.path = tempfile.mkdtemp(prefix='reader-hba-synthetic-', dir='/tmp')
        os.chmod(self.path, 0o700)
        self.token = secrets.token_hex(32).encode('ascii')
        self.root = os.open(self.path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        root_stat = os.fstat(self.root)
        self.root_id = (root_stat.st_dev, root_stat.st_ino)
        _write_exclusive(self.root, '.fixture', self.token)
        os.mkdir('hba', 0o700, dir_fd=self.root)
        os.mkdir('journal', 0o700, dir_fd=self.root)
        os.fsync(self.root)
        self.hba = os.open('hba', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=self.root)
        self.journal = os.open('journal', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=self.root)
        self.hba_id = self._identity(self.hba)
        self.journal_id = self._identity(self.journal)
        _write_exclusive(self.hba, 'pg_hba.conf', ORIGINAL)
        _write_exclusive(self.journal, '.lock', b'synthetic fixture lock\n')
        self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=self.journal)
        _regular(self.lock)
        fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self._validate()

    @staticmethod
    def _identity(fd):
        s = os.fstat(fd)
        if not (stat.S_ISDIR(s.st_mode) and s.st_uid == 0 and s.st_gid == 0
                and stat.S_IMODE(s.st_mode) == 0o700):
            raise RuntimeError('unsafe fixture directory')
        if os.listxattr(fd):
            raise RuntimeError('fixture directory ACL/xattr refused')
        return (s.st_dev, s.st_ino)

    def _validate(self):
        if (os.path.dirname(self.path) != '/tmp'
                or not os.path.basename(self.path).startswith('reader-hba-synthetic-')
                or os.path.realpath(self.path) != self.path
                or self._identity(self.root) != self.root_id
                or self._identity(self.hba) != self.hba_id
                or self._identity(self.journal) != self.journal_id
                or _read(self.root, '.fixture') != self.token):
            raise RuntimeError('fixture identity changed')
        for name, identity in [('hba', self.hba_id), ('journal', self.journal_id)]:
            current = os.stat(name, dir_fd=self.root, follow_symlinks=False)
            if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino) != identity:
                raise RuntimeError('fixture directory replaced')
        current = os.stat(self.path, follow_symlinks=False)
        if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino) != self.root_id:
            raise RuntimeError('fixture root replaced')

    def _exists(self, name):
        try:
            os.stat(name, dir_fd=self.journal, follow_symlinks=False)
            return True
        except FileNotFoundError:
            return False

    def _mark(self, name, value):
        self._validate()
        _write_exclusive(self.journal, name, value)
        if _read(self.journal, name) != value:
            raise RuntimeError('fixture journal verification failed')

    def prepare(self):
        self._validate()
        if any(self._exists(x) for x in ('backup', 'prepared', 'install-intent', 'commit-unknown')):
            raise RuntimeError('fixture already used')
        original = _read(self.hba, 'pg_hba.conf')
        if original != ORIGINAL:
            raise RuntimeError('fixture content is not the synthetic original')
        _write_exclusive(self.journal, 'backup', original)
        if _read(self.journal, 'backup') != original:
            raise RuntimeError('fixture backup verification failed')
        self._mark('prepared', _sha(original) + b'\n')

    def _backup(self):
        backup = _read(self.journal, 'backup')
        if backup != ORIGINAL or _read(self.journal, 'prepared') != _sha(backup) + b'\n':
            raise RuntimeError('fixture backup identity changed')
        # An earlier sync failure may have left a visible but non-durable file.
        _confirm(self.journal, 'backup', backup)
        _confirm(self.journal, 'prepared', _sha(backup) + b'\n')
        return backup

    def _replace(self, stage, expected_before, data):
        self._validate()
        if _read(self.hba, 'pg_hba.conf') != expected_before:
            raise RuntimeError('fixture HBA changed')
        _write_exclusive(self.hba, stage, data)
        if _read(self.hba, stage) != data or _read(self.hba, 'pg_hba.conf') != expected_before:
            raise RuntimeError('fixture staging verification failed')
        os.replace(stage, 'pg_hba.conf', src_dir_fd=self.hba, dst_dir_fd=self.hba)
        os.fsync(self.hba)
        if _read(self.hba, 'pg_hba.conf') != data:
            raise RuntimeError('fixture replacement verification failed')

    def install(self):
        self._validate()
        self._backup()
        if self._exists('install-intent') or self._exists('commit-unknown'):
            raise RuntimeError('fixture install already attempted')
        self._mark('install-intent', _sha(GATE) + b'\n')
        self._replace('gate.stage', ORIGINAL, GATE)
        self._mark('installed', _sha(GATE) + b'\n')

    def mark_commit_unknown(self):
        self._validate()
        if not self._exists('installed') or not self._exists('synthetic-probes'):
            raise RuntimeError('fixture has no simulated probe evidence')
        if _read(self.journal, 'synthetic-probes') != b'synthetic-only\n':
            raise RuntimeError('invalid synthetic probe marker')
        _confirm(self.journal, 'installed', _sha(GATE) + b'\n')
        _confirm(self.journal, 'synthetic-probes', b'synthetic-only\n')
        self._mark('commit-unknown', b'hold forever for manual reconciliation\n')

    def restore(self):
        self._validate()
        backup = self._backup()
        if (self._exists('commit-unknown') or self._exists('restore-intent')
                or not self._exists('installed') or not self._exists('synthetic-probes')):
            raise RuntimeError('fixture restoration refused: uncertain or unverified')
        if (_read(self.journal, 'installed') != _sha(GATE) + b'\n'
                or _read(self.journal, 'synthetic-probes') != b'synthetic-only\n'):
            raise RuntimeError('invalid synthetic verification evidence')
        _confirm(self.journal, 'installed', _sha(GATE) + b'\n')
        _confirm(self.journal, 'synthetic-probes', b'synthetic-only\n')
        self._mark('restore-intent', _sha(backup) + b'\n')
        self._replace('restore.stage', GATE, backup)
        self._mark('restored', _sha(backup) + b'\n')

    def status(self):
        self._validate()
        if self._exists('commit-unknown'):
            return 'COMMIT_UNKNOWN_HOLD'
        if self._exists('restore-intent') and not self._exists('restored'):
            return 'RESTORE_UNKNOWN_HOLD'
        if self._exists('restored'):
            return 'RESTORED_RELOAD_UNVERIFIED_HOLD'
        if self._exists('install-intent'):
            return 'INSTALL_OR_PROBE_UNKNOWN_HOLD'
        if self._exists('prepared'):
            return 'PREPARED_HOLD'
        return 'INITIAL_OR_PREPARE_UNKNOWN_HOLD'

    def close(self):
        # Only releases this fixture's advisory lock and fds; never restores HBA
        # or removes data. All leftovers remain inspectable after failure.
        for fd in (self.lock, self.journal, self.hba, self.root):
            os.close(fd)
