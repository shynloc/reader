#!/usr/bin/python3 -I
"""Fail-closed initial audit for existing media handles and foreign mounts.

This is a bounded observation of /proc, not a lock or an authorization. It
cannot stop a newly privileged process, a later mount, a saved namespace fd,
or a kernel/Docker administrator. It must never open the production gate.
"""
import os
import posixpath
import re
import stat

import host_production_runner as runner
import host_docker_runner_binding as docker


class MediaProcessAuditError(RuntimeError):
    pass


def _fail():
    raise MediaProcessAuditError('Existing media access cannot be ruled out.')


def _unescape(value):
    return re.sub(r'\\([0-7]{3})', lambda match: chr(int(match.group(1), 8)), value)


def _mounts(pid):
    with open('/proc/%s/mountinfo' % pid, 'rt', encoding='utf8') as stream:
        raw = stream.read(8 * 1024 * 1024 + 1)
    if len(raw) > 8 * 1024 * 1024: _fail()
    result = []
    for line in raw.splitlines():
        parts = line.split(' ')
        if len(parts) < 10 or '-' not in parts or not re.fullmatch(r'[0-9]+:[0-9]+', parts[2]): _fail()
        root, point = _unescape(parts[3]), _unescape(parts[4])
        separator = parts.index('-')
        if separator + 1 >= len(parts) or not point.startswith('/'): _fail()
        # Linux nsfs bind mounts use e.g. net:[4026531993] as their root,
        # rather than a filesystem path. Keep them in the inventory so an
        # unexpected match against the target device still fails closed.
        if not root.startswith('/') and not (
            parts[separator + 1] == 'nsfs' and
            re.fullmatch(r'(?:net|mnt|pid|user|uts|ipc|cgroup|time):\[[0-9]+\]', root)
        ): _fail()
        result.append((parts[2], root, point, parts[5].split(',')))
    return result


def _contains(parent, child):
    return child == parent or child.startswith(parent.rstrip('/') + '/')


def _volume_root(path):
    candidates = [entry for entry in _mounts('self') if _contains(entry[2], path)]
    if not candidates: _fail()
    candidates.sort(key=lambda item: len(item[2]), reverse=True)
    # The reviewed fence stacks a read-only bind over the original mount.
    # Accept at most two views of the identical device and filesystem root;
    # any differing or additional stack remains ambiguous and must refuse.
    top = [entry for entry in candidates if entry[2] == candidates[0][2]]
    if len(top) > 2 or any(entry[:2] != top[0][:2] for entry in top): _fail()
    dev, root, point, _ = candidates[0]
    if not root.startswith('/'): _fail()
    suffix = path[len(point):].lstrip('/') if point != '/' else path.lstrip('/')
    return dev, posixpath.normpath(posixpath.join(root, suffix))


def _inventory(path):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC | os.O_NOFOLLOW
    root = os.open(path, flags); open_fds = [root]
    try:
        initial = os.fstat(root); device = initial.st_dev
        dirs = {(device, initial.st_ino)}; files = set(); pending = [(root, 0)]; count = 0
        while pending:
            parent, depth = pending.pop()
            if depth > 8: _fail()
            before = os.fstat(parent); names = os.listdir(parent)
            count += len(names)
            if count > 100000: _fail()
            for name in names:
                if name in ('.', '..') or '/' in name or '\x00' in name: _fail()
                entry = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if entry.st_dev != device or stat.S_ISLNK(entry.st_mode): _fail()
                if stat.S_ISDIR(entry.st_mode):
                    child = os.open(name, flags, dir_fd=parent); open_fds.append(child)
                    child_stat = os.fstat(child)
                    if (child_stat.st_dev, child_stat.st_ino) != (entry.st_dev, entry.st_ino): _fail()
                    dirs.add((device, entry.st_ino)); pending.append((child, depth + 1))
                elif stat.S_ISREG(entry.st_mode):
                    if entry.st_nlink != 1: _fail()
                    files.add((device, entry.st_ino))
                else: _fail()
            after = os.fstat(parent)
            if (before.st_dev, before.st_ino, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_mtime_ns, after.st_ctime_ns): _fail()
        return device, dirs, files
    finally:
        for fd in reversed(open_fds): os.close(fd)


def _pids():
    values = sorted(int(name) for name in os.listdir('/proc') if name.isdecimal())
    if len(values) > 32768: _fail()
    return values


def _starttime(pid):
    with open('/proc/%d/stat' % pid, 'rt', encoding='ascii') as stream:
        value = stream.read(65537)
    if len(value) > 65536 or ')' not in value: _fail()
    fields = value.rsplit(')', 1)[1].strip().split()
    if len(fields) < 20 or not fields[19].isdecimal(): _fail()
    return fields[19]


def _pid_snapshot():
    result = {}
    for pid in _pids():
        if pid == os.getpid(): continue
        try: result[pid] = _starttime(pid)
        except FileNotFoundError:
            if os.path.exists('/proc/%d' % pid): _fail()
    return result


def _scan_processes_stably(device, dirs, files, dev, root, namespace):
    # Scan each new PID incarnation, then require two matching snapshots.
    # Processes that have exited need no inspection; reused PIDs do. This
    # remains a bounded observation, not a lock against subsequent activity.
    checked = set()
    for _ in range(8):
        current = _pid_snapshot()
        for pid, start in current.items():
            identity = (pid, start)
            if identity in checked: continue
            try:
                _scan_process(pid, device, dirs, files, dev, root, namespace)
                if _starttime(pid) == start: checked.add(identity)
            except FileNotFoundError:
                if os.path.exists('/proc/%d' % pid): _fail()
        latest = _pid_snapshot()
        if all((pid, start) in checked for pid, start in latest.items()) and latest == _pid_snapshot():
            return
    _fail()


def _fd_flags(pid, fd):
    with open('/proc/%d/fdinfo/%s' % (pid, fd), 'rt', encoding='ascii') as stream:
        lines = stream.read(65537)
    if len(lines) > 65536: _fail()
    flags = [line.split(':', 1)[1].strip() for line in lines.splitlines() if line.startswith('flags:')]
    if len(flags) != 1 or not re.fullmatch(r'[0-7]+', flags[0]): _fail()
    return int(flags[0], 8)


def _scan_process(pid, device, directories, files, target_dev, target_root, host_namespace):
    proc = '/proc/%d' % pid
    with open(proc + '/stat', 'rt', encoding='ascii') as stream:
        process_stat = stream.read(65537)
    if len(process_stat) > 65536 or ')' not in process_stat: _fail()
    fields = process_stat.rsplit(')', 1)[1].strip().split()
    if len(fields) < 20 or not fields[6].isdecimal() or not fields[19].isdecimal(): _fail()
    if fields[0] == 'Z':
        # A zombie has exited and has no file table, cwd or mappings. Check
        # the same PID incarnation remains a zombie before treating it as
        # clear; PID reuse or an unreadable live process still refuses.
        with open(proc + '/stat', 'rt', encoding='ascii') as stream:
            again = stream.read(65537)
        if len(again) > 65536 or ')' not in again: _fail()
        after = again.rsplit(')', 1)[1].strip().split()
        if len(after) < 20 or after[0] != 'Z' or after[19] != fields[19]: _fail()
        return
    if int(fields[6]) & 0x00200000: return  # PF_KTHREAD: no user address space or file table
    namespace = os.stat(proc + '/ns/mnt').st_ino
    if namespace != host_namespace:
        for dev, root, _point, options in _mounts(pid):
            if dev == target_dev and not root.startswith('/'): _fail()
            if dev == target_dev and 'rw' in options and (_contains(root, target_root) or _contains(target_root, root)): _fail()
    for kind in ('cwd', 'root'):
        item = os.stat(proc + '/' + kind)
        if (item.st_dev, item.st_ino) in directories: _fail()
    descriptors = os.listdir(proc + '/fd')
    if len(descriptors) > 65536: _fail()
    for fd in descriptors:
        if not fd.isdecimal(): _fail()
        try:
            item = os.stat(proc + '/fd/' + fd)
            identity = (item.st_dev, item.st_ino)
            if identity in directories or identity in files and _fd_flags(pid, fd) & getattr(os, 'O_ACCMODE', 3) != os.O_RDONLY: _fail()
        except FileNotFoundError:
            # A descriptor may close between enumeration and inspection.
            continue
    with open(proc + '/maps', 'rt', encoding='utf8') as stream:
        data = stream.read(16 * 1024 * 1024 + 1)
    if len(data) > 16 * 1024 * 1024: _fail()
    for line in data.splitlines():
        fields = line.split(None, 5)
        if len(fields) < 5 or len(fields[1]) != 4: _fail()
        if fields[1][1] == 'w' and fields[1][3] == 's' and fields[4].isdecimal():
            parts = fields[3].split(':')
            if len(parts) != 2: _fail()
            try: dev = os.makedev(int(parts[0], 16), int(parts[1], 16))
            except ValueError: _fail()
            if (dev, int(fields[4])) in files: _fail()


def require_no_preexisting_media_access():
    """Require a stable, no-writer initial observation before attaching mounts.

    The volume is selected solely by the reviewed runner policy and Docker.
    Any inaccessible live process, unstable inventory or foreign writable mount
    refuses. No paths, process names or file contents are emitted.
    """
    try:
        config, config_hash, policy, writer_hash = runner._config()
        import json
        path = json.loads(docker._exec(['volume','inspect','--format','{{json .Mountpoint}}',config['mediaVolume']]).strip())
        expected = '/var/lib/docker/volumes/' + config['mediaVolume'] + '/_data'
        if config['format'] != 'reader-production-runner/4' or path != expected or os.path.realpath(path) != path: _fail()
        device, dirs, files = _inventory(path)
        dev, root = _volume_root(path)
        if dev != '%d:%d' % (os.major(device), os.minor(device)): _fail()
        namespace = os.stat('/proc/self/ns/mnt').st_ino
        _scan_processes_stably(device, dirs, files, dev, root, namespace)
        if (device, dirs, files) != _inventory(path) or runner._config() != (config, config_hash, policy, writer_hash): _fail()
        return {'format':'reader-media-existing-access-observation/1', 'generation':config['generation'],
                'runnerPolicySha256':config_hash, 'existingHandlesClear':True, 'foreignWritableMountsClear':True,
                'continuousFenceVerified':False, 'gateOpened':False, 'mayCommit':False}
    except Exception:
        raise MediaProcessAuditError('Existing media access cannot be ruled out.') from None
