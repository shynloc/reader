#!/usr/bin/python3 -I
"""Persist one private HBA copy. No HBA mutation, gate or release authority.

All paths and the HBA reader are fixed. The root-owned store must be provisioned
in advance. A visible manifest after an interrupted call is not a completion
receipt. Root, trusted code, kernel, mount namespace and storage are trusted.
"""
import sys
sys.dont_write_bytecode = True

import fcntl
import hashlib
import json
import os
import stat
import types


class BackupError(RuntimeError):
    pass


def _fail():
    raise BackupError('HBA backup unavailable or uncertain.')


def _known_xattr_snapshot(path_or_fd):
    """Accept only a readable SELinux label; unknown attributes remain refused.

    This checks visibility, not whether an LSM policy enforces isolation.
    Host root and its LSM policy are within the trusted operator boundary.
    """
    names = set(os.listxattr(path_or_fd))
    if not names <= {'security.selinux'}:
        _fail()
    if names:
        label = os.getxattr(path_or_fd, 'security.selinux')
        body = label[:-1] if label.endswith(b'\x00') else label
        if not body or len(label) > 4096 or any(byte < 0x20 or byte > 0x7e for byte in body):
            _fail()
        return label
    return None


def _known_xattrs(path_or_fd):
    _known_xattr_snapshot(path_or_fd)
    return True


def _id(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid, st.st_nlink)


def _content_id(st):
    return (*_id(st), st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def _dir(fd, private=False):
    st = os.fstat(fd)
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_gid != 0
            or st.st_mode & 0o7022 or st.st_mode & 0o500 != 0o500
            or (private and stat.S_IMODE(st.st_mode) != 0o700) or not _known_xattrs(fd)):
        _fail()
    return st


def _file(fd, mode, allow_empty=False, limit=131072):
    st = os.fstat(fd)
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_gid != 0 or st.st_nlink != 1
            or stat.S_IMODE(st.st_mode) != mode or st.st_size > limit
            or (not allow_empty and st.st_size == 0) or not _known_xattrs(fd)):
        _fail()
    return st


def _read(fd, st):
    os.lseek(fd, 0, os.SEEK_SET); result = bytearray()
    while len(result) < st.st_size:
        block = os.read(fd, st.st_size - len(result))
        if not block: _fail()
        result.extend(block)
    if os.read(fd, 1): _fail()
    return bytes(result)


def _security_visibility():
    # trusted.* visibility needs host-level CAP_SYS_ADMIN. User-namespaced root,
    # Unknown LSMs remain unsupported. Known SELinux and BPF are permitted only
    # within the explicitly trusted host root/kernel/policy boundary; their
    # presence does not establish a fence or authorize a production operation.
    with open('/proc/self/status', 'rt', encoding='ascii') as stream:
        caps = [line.split(':', 1)[1].strip() for line in stream if line.startswith('CapEff:')]
    if len(caps) != 1 or not int(caps[0], 16) & (1 << 21): _fail()
    for path in ('/proc/self/uid_map', '/proc/self/gid_map'):
        with open(path, 'rt', encoding='ascii') as stream:
            entries = [line.split() for line in stream]
        if entries != [['0', '0', '4294967295']]: _fail()
    own = os.stat('/proc/self/ns/user'); init = os.stat('/proc/1/ns/user')
    if (own.st_dev, own.st_ino) != (init.st_dev, init.st_ino): _fail()
    fd = os.open('/sys/kernel/security/lsm', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        _mount(fd, ('securityfs',))
        raw = os.read(fd, 1025)
        if len(raw) > 1024 or os.read(fd, 1): _fail()
    finally:
        os.close(fd)
    names = set(raw.decode('ascii').strip().split(','))
    if not names or not names <= {'capability', 'landlock', 'yama', 'safesetid', 'selinux', 'bpf'}:
        _fail()


def _mount(fd, allowed=('ext4', 'xfs')):
    # Resolve the actual mount of this open directory, not a supplied path.
    with open('/proc/self/fdinfo/%d' % fd, 'rt', encoding='ascii') as stream:
        ids = [line.split(':', 1)[1].strip() for line in stream if line.startswith('mnt_id:')]
    if len(ids) != 1 or not ids[0].isdigit(): _fail()
    with open('/proc/self/mountinfo', 'rt', encoding='utf8', errors='surrogateescape') as stream:
        entries = [line.rstrip('\n').split(' - ', 1) for line in stream]
    matched = [entry for entry in entries if len(entry) == 2 and entry[0].split()[0] == ids[0]]
    if len(matched) != 1 or matched[0][1].split()[0] not in allowed: _fail()
    return ids[0]


def _load_reader():
    # Load only the fixed root-controlled sibling installed by a trusted host
    # administrator. A matching path is not an independent Owner approval.
    fds = []; links = []
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        root = os.open('/', flags); fds.append(root); root_id = _id(_dir(root)); parent = root
        for name in ('usr', 'local', 'lib', 'reader-workbench'):
            child = os.open(name, flags, dir_fd=parent); fds.append(child)
            ident = _id(_dir(child)); links.append((parent, name, child, ident)); parent = child
        fd = os.open('host_hba_snapshot.py', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                     | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent); fds.append(fd)
        before = _file(fd, 0o644); body = _read(fd, before)
        if (_content_id(_file(fd, 0o644)) != _content_id(before)
                or _content_id(os.stat('host_hba_snapshot.py', dir_fd=parent, follow_symlinks=False)) != _content_id(before)):
            _fail()
        for upper, name, child, ident in links:
            if (_id(_dir(child)) != ident or _id(os.stat(name, dir_fd=upper, follow_symlinks=False)) != ident): _fail()
        if _id(_dir(root)) != root_id or _id(os.stat('/', follow_symlinks=False)) != root_id: _fail()
        module = types.ModuleType('reader_fixed_hba_snapshot')
        exec(compile(body, '/usr/local/lib/reader-workbench/host_hba_snapshot.py', 'exec'), module.__dict__)
        return module
    finally:
        for fd in reversed(fds): os.close(fd)


class _Store:
    def __init__(self):
        self.fds = []; self.links = []
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        try:
            root = os.open('/', flags); self.fds.append(root); self.root = root; self.root_id = _id(_dir(root))
            parent = root
            for name in ('var', 'lib', 'reader-workbench', 'hba-backup'):
                child = os.open(name, flags, dir_fd=parent); self.fds.append(child)
                ident = _id(_dir(child, name == 'hba-backup')); self.links.append((parent, name, child, ident))
                parent = child
            self.directory = parent; self.mount_id = _mount(parent)
            self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                                | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent); self.fds.append(self.lock)
            self.lock_id = _id(_file(self.lock, 0o600, True))
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.check()
            if sorted(os.listdir(parent)) != ['.lock']: _fail()
        except Exception:
            self.close(); raise

    def check(self):
        if _id(_dir(self.root)) != self.root_id or _id(os.stat('/', follow_symlinks=False)) != self.root_id: _fail()
        for parent, name, child, ident in self.links:
            if (_id(_dir(child, name == 'hba-backup')) != ident
                    or _id(os.stat(name, dir_fd=parent, follow_symlinks=False)) != ident): _fail()
        if (_mount(self.directory) != self.mount_id or _id(_file(self.lock, 0o600, True)) != self.lock_id
                or _id(os.stat('.lock', dir_fd=self.directory, follow_symlinks=False)) != self.lock_id): _fail()

    def write(self, name, body):
        if name not in ('intent.json', 'original.hba', 'manifest.json') or not body or len(body) > 131072: _fail()
        self.check()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=self.directory)
        try:
            os.fchmod(fd, 0o600)
            view = memoryview(body)
            while view:
                count = os.write(fd, view)
                if count <= 0: _fail()
                view = view[count:]
            _file(fd, 0o600); os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(self.directory)
        self.check(); self.confirm(name, body)

    def confirm(self, name, expected):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self.directory)
        try:
            before = _file(fd, 0o600); actual = _read(fd, before)
            if (actual != expected or _content_id(_file(fd, 0o600)) != _content_id(before)
                    or _content_id(os.stat(name, dir_fd=self.directory, follow_symlinks=False)) != _content_id(before)):
                _fail()
        finally:
            os.close(fd)

    def close(self):
        for fd in reversed(self.fds): os.close(fd)
        self.fds = []


_SAMPLE_KEYS = ('systemIdentifier', 'databaseOid', 'serverVersion', 'postmasterStart',
                'postmasterPid', 'postmasterStartTicks', 'postmasterUid', 'postmasterGid',
                'hbaSha256', 'hbaBytes', 'fileDevice', 'fileInode', 'fileUid', 'fileGid',
                'fileMode', 'fileAtimeNs', 'fileMtimeNs', 'fileCtimeNs')


def _same(left, right):
    return all(left.get(key) == right.get(key) for key in _SAMPLE_KEYS)


def backup():
    if sys.platform != 'linux' or os.geteuid() != 0: _fail()
    _security_visibility()
    reader = _load_reader(); store = _Store(); paths = None
    try:
        first = reader.snapshot()
        paths = reader._Paths()
        source_mount = _mount(paths.hba, ('ext4', 'tmpfs'))
        if _mount(paths.hba_dir, ('ext4', 'tmpfs')) != source_mount: _fail()
        st = paths.hba_stat; body = paths.hba_bytes
        if (hashlib.sha256(body).hexdigest() != first['hbaSha256'] or len(body) != first['hbaBytes']
                or str(st.st_dev) != first['fileDevice'] or str(st.st_ino) != first['fileInode']
                or st.st_uid != first['fileUid'] or st.st_gid != first['fileGid']
                or str(st.st_atime_ns) != first['fileAtimeNs']
                or str(st.st_mtime_ns) != first['fileMtimeNs'] or str(st.st_ctime_ns) != first['fileCtimeNs']):
            _fail()
        paths.check(); second = reader.snapshot()
        if not _same(first, second): _fail()
        # With no xattrs accepted by the reader, this exact metadata subset is
        # all the module supports. The extent of xattr visibility is a host assumption.
        metadata = {key: first[key] for key in _SAMPLE_KEYS}
        parent = os.fstat(paths.hba_dir)
        metadata.update(parentDevice=str(parent.st_dev), parentInode=str(parent.st_ino),
                        parentUid=parent.st_uid, parentGid=parent.st_gid,
                        parentMode=oct(stat.S_IMODE(parent.st_mode)), sourceMountId=source_mount)
        intent = {'format': 'reader-hba-backup-intent/1', 'source': metadata,
                  'hasVisibleXattrs': False, 'ownerApprovalVerified': False}
        encoded = lambda value: (json.dumps(value, sort_keys=True, separators=(',', ':'))+'\n').encode('ascii')
        intent_bytes = encoded(intent)
        store.write('intent.json', intent_bytes)
        paths.check(); store.write('original.hba', body)
        manifest = {'format': 'reader-hba-backup-manifest/1', 'intentSha256': hashlib.sha256(intent_bytes).hexdigest(),
                    'source': metadata, 'backupSha256': hashlib.sha256(body).hexdigest(),
                    'status': 'requires_independent_review', 'productionReplaceReady': False}
        manifest_bytes = encoded(manifest)
        paths.check(); store.write('manifest.json', manifest_bytes)
        store.check(); store.confirm('intent.json', intent_bytes); store.confirm('original.hba', body)
        store.confirm('manifest.json', manifest_bytes); paths.check()
        if not _same(first, reader.snapshot()): _fail()
        store.check(); paths.check()
        _security_visibility()
        if (_mount(paths.hba, ('ext4', 'tmpfs')) != source_mount
                or _mount(paths.hba_dir, ('ext4', 'tmpfs')) != source_mount): _fail()
        return {'backupWritten': True, 'backupSha256': manifest['backupSha256'], 'backupBytes': len(body),
                'storageFsyncReturned': True, 'powerLossDurabilityVerified': False,
                'ownerApprovalVerified': False, 'antiRollbackVerified': False,
                'continuousFenceVerified': False, 'productionReplaceReady': False, 'hbaChanged': False}
    finally:
        if paths is not None: paths.close()
        store.close()


if __name__ == '__main__':
    if len(sys.argv) != 1:
        print('{"ok":false,"code":"hba_backup_unavailable"}', file=sys.stderr); sys.exit(1)
    try:
        print(json.dumps({'ok': True, 'result': backup()}, separators=(',', ':')))
    except Exception:
        print('{"ok":false,"code":"hba_backup_unavailable"}', file=sys.stderr); sys.exit(1)
