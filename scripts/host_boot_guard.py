#!/usr/bin/python3 -I
"""Fail-closed ExecStartPre for independently reviewed writer/runtime units.

Install an Owner-reviewed unit drop-in that invokes this fixed script with the
unit's fixed name. It only inspects pre-provisioned root-owned ext4 intent
stores; it never deletes records, resumes writers, changes nft, or releases a
fence. It protects only units to which such a drop-in was actually attached.
"""
import fcntl
import os
import re
import stat
import sys


def _trusted_imports():
    def label_ok(path):
        names = set(os.listxattr(path))
        if not names <= {'security.selinux'}:
            return False
        if names:
            label = os.getxattr(path, 'security.selinux')
            body = label[:-1] if label.endswith(b'\x00') else label
            if not body or len(label) > 4096 or any(byte < 0x20 or byte > 0x7e for byte in body):
                return False
        return True
    for path in ('/', '/usr', '/usr/local', '/usr/local/lib', '/usr/local/lib/reader-workbench'):
        item = os.lstat(path)
        if (not stat.S_ISDIR(item.st_mode) or stat.S_ISLNK(item.st_mode) or item.st_uid != 0
                or item.st_gid != 0 or item.st_mode & 0o7022 or not label_ok(path)):
            raise RuntimeError('untrusted installation')
    file = os.lstat('/usr/local/lib/reader-workbench/host_boot_guard.py')
    if (not stat.S_ISREG(file.st_mode) or stat.S_ISLNK(file.st_mode) or file.st_uid != 0 or file.st_gid != 0
            or file.st_nlink != 1 or file.st_mode & 0o6022 or not label_ok('/usr/local/lib/reader-workbench/host_boot_guard.py')):
        raise RuntimeError('untrusted installation')
    sys.path.insert(0, '/usr/local/lib/reader-workbench')


def allow_reviewed_unit_start(unit):
    import host_hba_backup as backup
    import host_network_quarantine as network
    import host_release_peer as peer
    import host_writer_quarantine as writer

    peer._host_namespace(); backup._security_visibility()
    if type(unit) is not str or not re.fullmatch(r'[A-Za-z0-9_.@:-]{1,180}\.service', unit):
        raise RuntimeError('invalid unit')
    policy, _ = network._policy(); writers, _ = writer._policy()
    if (unit not in policy['bootProtectedUnits'] or policy['generation'] != writers['generation']
            or policy['postgresPolicySha256'] != writers['pgFencePolicySha256']
            or not set(writers['services']).issubset(policy['bootProtectedUnits'])
            or writers['containers'] and policy['containerRuntimeUnit'] is None):
        raise RuntimeError('unit not covered')

    fds = []; links = []; stores = []
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        root = os.open('/', flags); fds.append(root); root_id = backup._id(backup._dir(root)); parent = root
        for part in ('var', 'lib', 'reader-workbench'):
            child = os.open(part, flags, dir_fd=parent); fds.append(child)
            ident = backup._id(backup._dir(child)); links.append((parent, part, child, ident)); parent = child
        # Acquire every intent lock without waiting. A live maintenance holder is
        # a stop condition, not a reason to wait and start the service later.
        for name in ('fence-lifetime', 'network-fence', 'media-fence', 'pg-fence', 'pg-container-fence', 'production-runner', 'runner-session'):
            directory = os.open(name, flags, dir_fd=parent); fds.append(directory)
            ident = backup._id(backup._dir(directory, True)); mount = backup._mount(directory, ('ext4', 'xfs'))
            lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory); fds.append(lock)
            lock_id = backup._id(backup._file(lock, 0o600, True)); fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            stores.append((parent, name, directory, ident, mount, lock, lock_id))
        if backup._id(backup._dir(root)) != root_id or backup._id(os.stat('/', follow_symlinks=False)) != root_id:
            raise RuntimeError('state changed')
        for upper, name, child, ident in links:
            if backup._id(backup._dir(child)) != ident or backup._id(os.stat(name, dir_fd=upper, follow_symlinks=False)) != ident:
                raise RuntimeError('state changed')
        for upper, name, directory, ident, mount, lock, lock_id in stores:
            if (backup._id(backup._dir(directory, True)) != ident
                    or backup._id(os.stat(name, dir_fd=upper, follow_symlinks=False)) != ident
                    or backup._mount(directory, ('ext4', 'xfs')) != mount or backup._id(backup._file(lock, 0o600, True)) != lock_id
                    or backup._id(os.stat('.lock', dir_fd=directory, follow_symlinks=False)) != lock_id
                    or sorted(os.listdir(directory)) != ['.lock']):
                raise RuntimeError('unresolved maintenance intent')
        # Re-read the root-controlled reviewed policy while all locks are held.
        current, _ = network._policy(); current_writers, _ = writer._policy()
        if current != policy or current_writers != writers:
            raise RuntimeError('policy changed')
        return True
    finally:
        for fd in reversed(fds):
            try: os.close(fd)
            except OSError: pass


def main():
    if len(sys.argv) != 2 or not sys.argv[1].startswith('--unit='):
        raise RuntimeError('invalid command')
    _trusted_imports()
    allow_reviewed_unit_start(sys.argv[1][7:])


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        print('reader-maintenance: unit start refused; inspect persistent maintenance intents', file=sys.stderr)
        sys.exit(1)
