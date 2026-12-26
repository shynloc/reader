#!/usr/bin/python3 -I
"""Independent host holder lifetime and durable crash barrier.

This module controls no PostgreSQL, Docker, media, or release operation. Its
kernel lock and pidfd protect only the *controller holder*, not the resources
being migrated. In particular it never mints a gate, COMMIT, retry or release
capability, and a lost holder does not prove that a physical fence is held.

The root-only directory and immutable .lock are provisioned externally on
ext4. A signed one-time Owner approval is consumed before writing an intent.
Re-entry with any previous intent is refused: there is no automatic stale-lock
stealing, cleanup, new window, or recovery after a crash/reboot.
"""
import fcntl
import hashlib
import json
import os
import re
import select
import time

import host_hba_backup as backup
import host_maintenance_journal as journal
import host_quarantine_approval as approval
import host_release_peer as peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_BOOT = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')


class HolderError(RuntimeError):
    pass


def _fail():
    raise HolderError('Host fence holder unavailable or requires manual recovery.')


def _encoded(value):
    return (json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True) + '\n').encode('ascii')


def _write_all(fd, data):
    view = memoryview(data)
    while view:
        count = os.write(fd, view)
        if count <= 0: _fail()
        view = view[count:]


class HostFenceLifetime:
    """One root host controller instance, never a migration permit.

    The open lifetime can be checked by trusted controller code while the same
    instance holds its lock. The durable intent survives process or host loss;
    future attempts then refuse and require independent human reconciliation.
    """
    def __init__(self):
        self._fds = []; self._links = []; self._closed = False; self._failed = False
        self._pid = os.getpid(); self._pidfd = -1; self._last_monotonic = 0
        peer._host_namespace(); backup._security_visibility()
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            root = os.open('/', flags); self._fds.append(root); self._root = root
            self._root_id = backup._id(backup._dir(root)); parent = root
            for part in ('var', 'lib', 'reader-workbench', 'fence-lifetime'):
                fd = os.open(part, flags, dir_fd=parent); self._fds.append(fd)
                ident = backup._id(backup._dir(fd, part == 'fence-lifetime'))
                self._links.append((parent, part, fd, ident)); parent = fd
            self._dir = parent; self._mount = backup._mount(parent)
            self._lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
            self._fds.append(self._lock); self._lock_id = backup._id(backup._file(self._lock, 0o600, True))
            fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if sorted(os.listdir(parent)) != ['.lock']: _fail()
            policy, policy_hash = writer._policy()
            with journal.HostMaintenanceJournal() as store:
                saved = store.snapshot()
                if (not saved or saved[0]['state'] != 'PREPARING' or saved[0]['generation'] != policy['generation']
                        or saved[0]['evidence'] != policy_hash or len(saved) != 1): _fail()
            boot = peer._read('/proc/sys/kernel/random/boot_id').decode('ascii').strip()
            if not _BOOT.fullmatch(boot): _fail()
            start = peer._start_ticks(self._pid)
            self._pidfd = os.pidfd_open(self._pid, 0); self._fds.append(self._pidfd)
            self._generation = policy['generation']; self._policy_hash = policy_hash
            self._owner_hash = policy['ownerPublicKeySha256']; self._boot = boot; self._start = start
            self._check_resources()
            approval.consume_host_approval('fence-holder', self._generation, policy_hash,
                                          policy['pgFencePolicySha256'], self._owner_hash)
            self._check_resources()
            now = time.time_ns() // 1_000_000
            if type(now) is not int or now < 0: _fail()
            intent = {'format': 'reader-host-fence-holder-intent/1', 'generation': self._generation,
                      'writerPolicySha256': policy_hash, 'ownerPublicKeySha256': self._owner_hash,
                      'bootId': boot, 'holderPid': self._pid, 'holderStartTicks': start,
                      'openedAtMs': now, 'physicalFenceVerified': False, 'mayCommit': False, 'mayRelease': False}
            self._intent = _encoded(intent); self._intent_sha = hashlib.sha256(self._intent).hexdigest()
            self._write_new('intent.json', self._intent)
            self._check_resources(); self._check_intent()
        except Exception:
            self._failed = True; self._close_fds(); raise HolderError('Host fence holder unavailable or requires manual recovery.') from None

    def _check_resources(self):
        if self._closed or self._failed or self._pid != os.getpid() or self._pidfd < 0: _fail()
        if backup._id(backup._dir(self._root)) != self._root_id or backup._id(os.stat('/', follow_symlinks=False)) != self._root_id: _fail()
        for parent, name, child, ident in self._links:
            if backup._id(backup._dir(child, name == 'fence-lifetime')) != ident or backup._id(os.stat(name, dir_fd=parent, follow_symlinks=False)) != ident: _fail()
        if (backup._mount(self._dir) != self._mount or backup._id(backup._file(self._lock, 0o600, True)) != self._lock_id
                or backup._id(os.stat('.lock', dir_fd=self._dir, follow_symlinks=False)) != self._lock_id): _fail()
        poll = select.poll(); poll.register(self._pidfd, select.POLLIN | select.POLLHUP | select.POLLERR)
        if poll.poll(0) or peer._start_ticks(self._pid) != self._start: _fail()
        if peer._read('/proc/sys/kernel/random/boot_id').decode('ascii').strip() != self._boot: _fail()
        value = time.monotonic_ns()
        if value < self._last_monotonic: _fail()
        self._last_monotonic = value
        current, digest = writer._policy()
        if digest != self._policy_hash or current['generation'] != self._generation or current['ownerPublicKeySha256'] != self._owner_hash: _fail()

    def _write_new(self, name, content):
        if name not in ('intent.json', 'stopped.json') or len(content) > 4096: _fail()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=self._dir)
        try:
            _write_all(fd, content); backup._file(fd, 0o600); os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(self._dir)

    def _check_intent(self):
        fd = os.open('intent.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self._dir)
        try:
            before = backup._file(fd, 0o600, limit=4096); raw = backup._read(fd, before)
            if (raw != self._intent or hashlib.sha256(raw).hexdigest() != self._intent_sha
                    or backup._content_id(os.fstat(fd)) != backup._content_id(before)
                    or backup._content_id(os.stat('intent.json', dir_fd=self._dir, follow_symlinks=False)) != backup._content_id(before)): _fail()
        finally:
            os.close(fd)

    def status(self):
        """Limited live-holder observation; it explicitly grants no operation."""
        try:
            self._check_resources(); self._check_intent()
            return {'format':'reader-host-fence-holder-status/1','generation':self._generation,
                    'intentSha256':self._intent_sha,'holderAlive':True,'physicalFenceVerified':False,
                    'mayCommit':False,'mayRetry':False,'mayRelease':False}
        except Exception:
            self._failed = True
            raise HolderError('Host fence holder unavailable or requires manual recovery.') from None

    def _close_fds(self):
        for fd in reversed(self._fds):
            try: os.close(fd)
            except OSError: pass
        self._fds = []; self._pidfd = -1

    def close(self):
        """Stop observation; retain durable intent and never release a fence."""
        if self._closed: return
        try:
            if not self._failed:
                self._check_resources(); self._check_intent()
                self._write_new('stopped.json', _encoded({'format':'reader-host-fence-holder-stopped/1',
                    'generation':self._generation,'intentSha256':self._intent_sha,'requiresManualReview':True}))
        finally:
            self._closed = True; self._close_fds()

    def __enter__(self): return self
    def __exit__(self, *_args): self.close()
