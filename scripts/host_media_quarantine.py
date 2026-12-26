#!/usr/bin/python3 -I
"""Explicitly place one reviewed host media path behind a read-only mount.

This is one narrow kernel restriction, not a media fence: old mounts, open file
descriptors, writable mappings, other namespaces, and Docker-created mounts
can still write. Runner/4 receives a root-controlled writable bind alias to the
same volume, created before the original host path becomes read-only.
It never runs on import, clears its journal, or grants a production gate.
"""
import ctypes
import fcntl
import hashlib
import json
import os
import platform
import re
import stat

import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_maintenance_journal as journal
import host_production_runner as runner
import host_quarantine_approval as approval
import host_release_peer as peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_PATH = re.compile(r'^/[A-Za-z0-9_./-]+$')


class MediaQuarantineError(RuntimeError):
    pass


def _fail():
    raise MediaQuarantineError('Media quarantine unavailable; manual reconciliation required.')


def _policy():
    raw = approval._read_file('media-fence.json', 0o600, 8192)
    value = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    fields = {'format', 'generation', 'runnerPolicySha256', 'volumeName', 'mediaPath',
              'mediaDevice', 'mediaInode', 'mediaUid', 'mediaGid'}
    if (type(value) is not dict or set(value) != fields or value['format'] != 'reader-host-media-fence-policy/1'
            or any(type(value[k]) is not str or not _HASH.fullmatch(value[k]) for k in ('generation', 'runnerPolicySha256'))
            or type(value['volumeName']) is not str or not runner._NAME.fullmatch(value['volumeName'])
            or type(value['mediaPath']) is not str or not _PATH.fullmatch(value['mediaPath'])
            or value['mediaPath'] == '/' or os.path.normpath(value['mediaPath']) != value['mediaPath']
            or any(type(value[k]) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}', value[k]) for k in ('mediaDevice', 'mediaInode'))
            or any(type(value[k]) is not int or value[k] < 1 for k in ('mediaUid', 'mediaGid'))):
        _fail()
    return value, hashlib.sha256(raw).hexdigest()


def _private_mount_topology(path):
    # Reject shared/slave propagation and nested mounts before covering a path.
    # This is a precondition, not proof that other namespaces have no aliases.
    with open('/proc/self/mountinfo', 'rt', encoding='ascii') as stream:
        lines = stream.read(1048577)
    if len(lines) > 1048576: _fail()
    parent = None
    for line in lines.splitlines():
        parts = line.split(' ')
        if '-' not in parts or len(parts) < 10: _fail()
        sep = parts.index('-')
        if sep < 6: _fail()
        mountpoint = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), parts[4])
        if mountpoint.startswith(path + '/'): _fail()
        if mountpoint == path or path.startswith(mountpoint.rstrip('/') + '/') or mountpoint == '/':
            if parent is not None and mountpoint == parent[0]: _fail()  # stacked mounts are ambiguous
            if parent is None or len(mountpoint) > len(parent[0]): parent = (mountpoint, parts[6:sep])
    if parent is None or any(x.startswith(('shared:', 'master:', 'propagate_from:')) for x in parent[1]): _fail()


def _has_exact_mount(path):
    with open('/proc/self/mountinfo', 'rt', encoding='ascii') as stream:
        text = stream.read(1048577)
    if len(text) > 1048576: _fail()
    for line in text.splitlines():
        parts = line.split(' ')
        if len(parts) < 10 or '-' not in parts: _fail()
        point = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), parts[4])
        if point == path: return True
    return False


def _open_root_controlled_path(path):
    # The approved leaf may belong to the runner, but every ancestor must be
    # root-owned and non-writable by other identities. Keep the leaf pinned.
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open('/', flags)
    try:
        parts = path.strip('/').split('/')
        for part in parts:
            info = os.fstat(fd)
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or not backup._known_xattrs(fd): _fail()
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd); fd = child
        result = fd; fd = None
        return result
    finally:
        if fd is not None: os.close(fd)


class _MediaJournal:
    def __init__(self):
        self.fds = []; self.links = []
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            root = os.open('/', flags); self.fds.append(root); self.root = root
            self.root_id = backup._id(backup._dir(root)); parent = root
            for name in ('var', 'lib', 'reader-workbench', 'media-fence'):
                child = os.open(name, flags, dir_fd=parent); self.fds.append(child)
                ident = backup._id(backup._dir(child, name == 'media-fence'))
                self.links.append((parent, name, child, ident)); parent = child
            self.directory = parent; self.mount_id = backup._mount(parent)
            self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
            self.fds.append(self.lock); self.lock_id = backup._id(backup._file(self.lock, 0o600, True))
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB); self.check()
            if sorted(os.listdir(parent)) != ['.lock']: _fail()
        except Exception:
            self.close(); raise

    def check(self):
        if backup._id(backup._dir(self.root)) != self.root_id or backup._id(os.stat('/', follow_symlinks=False)) != self.root_id: _fail()
        for parent, name, child, ident in self.links:
            if (backup._id(backup._dir(child, name == 'media-fence')) != ident
                    or backup._id(os.stat(name, dir_fd=parent, follow_symlinks=False)) != ident): _fail()
        if (backup._mount(self.directory) != self.mount_id or backup._id(backup._file(self.lock, 0o600, True)) != self.lock_id
                or backup._id(os.stat('.lock', dir_fd=self.directory, follow_symlinks=False)) != self.lock_id): _fail()

    def write(self, name, value):
        if name not in ('intent.json', 'installed.json'): _fail()
        self.check(); body = (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        if len(body) > 4096: _fail()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=self.directory)
        try:
            view = memoryview(body)
            while view:
                count = os.write(fd, view)
                if count <= 0: _fail()
                view = view[count:]
            backup._file(fd, 0o600); os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(self.directory); self.check()

    def close(self):
        for fd in reversed(self.fds):
            try: os.close(fd)
            except OSError: pass
        self.fds = []


class _MountAttr(ctypes.Structure):
    _fields_ = [('attr_set', ctypes.c_uint64), ('attr_clr', ctypes.c_uint64),
                ('propagation', ctypes.c_uint64), ('userns_fd', ctypes.c_uint64)]


def _attach_readonly(source_fd, path):
    # Linux new mount API: clone detached, set RDONLY, then attach in one move.
    # No writable intermediate bind mount is exposed. Unsupported kernels fail.
    if platform.machine() not in ('x86_64', 'aarch64'): _fail()
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    tree = libc.syscall(428, source_fd, ctypes.c_char_p(b''), 1 | os.O_CLOEXEC | 0x1000)
    if tree < 0: _fail()
    try:
        attr = _MountAttr(1, 0, 0, 0)  # MOUNT_ATTR_RDONLY
        if libc.syscall(442, tree, ctypes.c_char_p(b''), 0x1000, ctypes.byref(attr), ctypes.sizeof(attr)) != 0: _fail()
        _private_mount_topology(path)
        if libc.syscall(429, tree, ctypes.c_char_p(b''), -100, ctypes.c_char_p(os.fsencode(path)), 4) != 0: _fail()
    finally:
        os.close(tree)


def _attach_runner_alias(source_fd, path):
    """Clone the original writable mount to the fixed private alias.

    This is intentionally done before covering the public Docker volume path.
    Alias access depends on the root-owned 0700 parent and trusted Docker/root;
    it does not invalidate pre-existing mounts, descriptors or mappings.
    """
    if platform.machine() not in ('x86_64', 'aarch64') or path != runner._MEDIA_WRITE_ALIAS: _fail()
    if os.path.realpath(path) != path: _fail()
    parent_fd = _open_root_controlled_path(os.path.dirname(path))
    try:
        parent = os.fstat(parent_fd)
        if parent.st_uid != 0 or parent.st_gid != 0 or stat.S_IMODE(parent.st_mode) != 0o700 or not backup._known_xattrs(parent_fd): _fail()
    finally:
        os.close(parent_fd)
    alias_fd = _open_root_controlled_path(path)
    try:
        alias = os.fstat(alias_fd)
        if (not stat.S_ISDIR(alias.st_mode) or alias.st_uid != 0 or alias.st_gid != 0
                or stat.S_IMODE(alias.st_mode) != 0o700 or not backup._known_xattrs(alias_fd)
                or os.listdir(alias_fd)): _fail()
        _private_mount_topology(path)
        if _has_exact_mount(path): _fail()
        libc = ctypes.CDLL(None, use_errno=True); libc.syscall.restype = ctypes.c_long
        tree = libc.syscall(428, source_fd, ctypes.c_char_p(b''), 1 | os.O_CLOEXEC | 0x1000)
        if tree < 0: _fail()
        try:
            if libc.syscall(429, tree, ctypes.c_char_p(b''), -100, ctypes.c_char_p(os.fsencode(path)), 4) != 0: _fail()
        finally:
            os.close(tree)
    finally:
        os.close(alias_fd)
    source, mounted = os.fstat(source_fd), os.stat(path, follow_symlinks=False)
    if ((source.st_dev, source.st_ino) != (mounted.st_dev, mounted.st_ino)
            or os.statvfs(path).f_flag & os.ST_RDONLY): _fail()


def _prepare_private_alias_parent():
    """Privatize only the fixed alias parent, never the shared /run mount.

    This runs after the durable media intent. Any partial failure is retained
    for operator review and must not be retried automatically.
    """
    parent=os.path.dirname(runner._MEDIA_WRITE_ALIAS)
    fd=_open_root_controlled_path(parent)
    try:
        before=os.fstat(fd)
        if (before.st_uid!=0 or before.st_gid!=0 or stat.S_IMODE(before.st_mode)!=0o700
                or not backup._known_xattrs(fd) or os.path.realpath(parent)!=parent or _has_exact_mount(parent)): _fail()
        # A self-bind is safe only if there are no mounts beneath the reviewed
        # private directory; the subsequent change applies to that bind alone.
        with open('/proc/self/mountinfo','rt',encoding='utf8') as stream:
            for line in stream:
                parts=line.split(' ')
                if len(parts)<10 or '-' not in parts:_fail()
                point=re.sub(r'\\([0-7]{3})',lambda m:chr(int(m.group(1),8)),parts[4])
                if point.startswith(parent+'/'): _fail()
        libc=ctypes.CDLL(None,use_errno=True);libc.mount.restype=ctypes.c_int
        target=ctypes.c_char_p(os.fsencode(parent))
        if libc.mount(target,target,None,4096,None)!=0:_fail()  # MS_BIND
        if libc.mount(None,target,None,1<<18,None)!=0:_fail()  # MS_PRIVATE
        after=os.stat(parent,follow_symlinks=False)
        if (before.st_dev,before.st_ino)!=(after.st_dev,after.st_ino):_fail()
        _private_mount_topology(runner._MEDIA_WRITE_ALIAS)
    finally:os.close(fd)


def install_reviewed_media_path_readonly():
    """Apply the narrow host-path restriction after separate Owner approval."""
    peer._host_namespace(); backup._security_visibility()
    policy, policy_hash = _policy(); config, runner_hash, wp, writer_hash = runner._config()
    if (policy['generation'] != wp['generation'] or policy['runnerPolicySha256'] != runner_hash
            or policy['volumeName'] != config['mediaVolume']): _fail()
    try:
        mountpoint = json.loads(docker._exec(['volume', 'inspect', '--format', '{{json .Mountpoint}}', policy['volumeName']]).strip())
    except Exception: _fail()
    path = policy['mediaPath']
    if mountpoint != path or os.path.realpath(path) != path: _fail()
    fd = _open_root_controlled_path(path)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISDIR(info.st_mode) or not backup._known_xattrs(fd) or str(info.st_dev) != policy['mediaDevice']
                or str(info.st_ino) != policy['mediaInode'] or info.st_uid != policy['mediaUid']
                or info.st_gid != policy['mediaGid']): _fail()
        backup._mount(fd, ('ext4', 'xfs')); _private_mount_topology(path)
        with journal.HostMaintenanceJournal() as maintenance:
            genesis = maintenance.snapshot()
            if (len(genesis) != 1 or genesis[0]['state'] != 'PREPARING'
                    or genesis[0]['generation'] != policy['generation'] or genesis[0]['evidence'] != writer_hash): _fail()
            state = _MediaJournal()
            try:
                # The media-fence scope binds its exact policy digest in the review's
                # pgPolicySha256 field, separately from the reviewed writer policy.
                approval.consume_host_approval('media-fence', policy['generation'], writer_hash, policy_hash, wp['ownerPublicKeySha256'])
                if (_policy()[1] != policy_hash or runner._config()[1] != runner_hash
                        or maintenance.snapshot() != genesis or os.path.realpath(path) != path
                        or (os.stat(path, follow_symlinks=False).st_dev, os.stat(path, follow_symlinks=False).st_ino) != (info.st_dev, info.st_ino)): _fail()
                import host_media_mount_audit
                mounts = host_media_mount_audit.inspect_reviewed_media_mounts()
                if (mounts.get('generation') != policy['generation'] or mounts.get('runnerPolicySha256') != runner_hash
                        or mounts.get('runnerRunning') is not False or mounts.get('continuousFenceVerified') is not False): _fail()
                if config['format'] == 'reader-production-runner/4':
                    import host_media_process_audit
                    before_processes = host_media_process_audit.require_no_preexisting_media_access()
                    if (before_processes.get('generation') != policy['generation']
                            or before_processes.get('runnerPolicySha256') != runner_hash
                            or before_processes.get('existingHandlesClear') is not True
                            or before_processes.get('foreignWritableMountsClear') is not True): _fail()
                state.write('intent.json', {'format':'reader-host-media-fence-intent/1', 'generation':policy['generation'],
                            'policySha256':policy_hash, 'runnerPolicySha256':runner_hash,
                            'mediaDevice':policy['mediaDevice'], 'mediaInode':policy['mediaInode']})
                # Runner/4 uses a fixed, separately mounted writable alias. Its
                # root-owned parent is inaccessible to the unprivileged runner;
                # Docker gives only the reviewed runner the alias as a bind.
                if config['format'] == 'reader-production-runner/4':
                    _prepare_private_alias_parent()
                    _attach_runner_alias(fd, runner._MEDIA_WRITE_ALIAS)
                _attach_readonly(fd, path)
                after_mounts = host_media_mount_audit.inspect_reviewed_media_mounts(require_alias_ready=True)
                if after_mounts != mounts: _fail()
                if config['format'] == 'reader-production-runner/4':
                    after_processes = host_media_process_audit.require_no_preexisting_media_access()
                    if after_processes != before_processes: _fail()
                state.write('installed.json', {'format':'reader-host-media-fence-installed/1', 'generation':policy['generation'], 'policySha256':policy_hash})
                return {'format':'reader-host-media-path-restriction/1', 'generation':policy['generation'],
                        'policySha256':policy_hash, 'writerPolicySha256':writer_hash,
                        'runnerPolicySha256':runner_hash, 'hostPathReadonlyAttached':True,
                        'runnerWritableAliasAttached':config['format'] == 'reader-production-runner/4',
                        'preexistingAccessObservedClear':config['format'] == 'reader-production-runner/4',
                        'physicalFenceVerified':False, 'runnerExclusiveWritable':False,
                        'mayCommit':False, 'mayRetry':False, 'mayRelease':False}
            finally:
                state.close()
    finally:
        os.close(fd)
