#!/usr/bin/python3 -I
"""Independently signed, single-use approval for host quarantine actions.

A valid approval authorizes only the exact writer or PostgreSQL quarantine
policy. It never grants a migration lease, physical fence, COMMIT or release.
The owner key and the review files are root-provisioned out of band. Root,
kernel, host filesystem and installed OpenSSL binary are trusted assumptions.
"""
import base64
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time

import host_hba_backup as backup
import host_release_peer as host_peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[0-9a-f]{64}$')
_RECORD = re.compile(r'^review-[0-9]{8}\.json$')
_DOMAIN = b'reader-workbench:host-quarantine-review:v1\0'
_KEY_PREFIX = bytes.fromhex('302a300506032b6570032100')
_MAX_TTL = 15 * 60 * 1000


class HostReviewError(RuntimeError):
    pass


def _fail():
    raise HostReviewError('Host approval unavailable, invalid, expired or replayed.')


def _canonical(item):
    return json.dumps(item, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')


def _read_file(name, mode, max_size):
    if name not in ('state-provision-approval.json', 'retire-window-manifest.json', 'retire-window-completion.json', 'retire-window.json', 'retire-window-approval.json', 'early-recovery.json', 'restart-window.json', 'restart-window-approval.json', 'restart-restore-approval.json', 'postclone-observe-request.json', 'reconcile-observation-request.json', 'topic-observe-request.json', 'topic-sign-request.json', 'owner-key.der', 'writer-approval.json', 'postgres-approval.json', 'runner-binding.json', 'runner-approval.json', 'runner-service.json', 'production-runner.json', 'production-runner-approval.json', 'runner-input-review.json', 'profile-candidate-request.json', 'media-sign-request.json', 'cutover-release.json', 'cutover-release-approval.json', 'source-release.json', 'source-release-approval.json', 'media-observation.json', 'host-attestation-request.json', 'host-signing-key.der', 'host-public-key.der', 'fence-holder-approval.json', 'network-fence-approval.json', 'network-fence.json', 'media-fence.json', 'media-fence-approval.json', 'pg-container.json', 'fresh-media.json', 'fresh-media-approval.json', 'clone-gate.json', 'clone-gate-approval.json', 'fresh-pg.json', 'fresh-pg-approval.json', 'pg-import-approval.json', 'reader-freeze.json', 'reader-freeze-approval.json'):
        _fail()
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fds = []
    try:
        root = os.open('/', flags); fds.append(root)
        root_id = backup._id(backup._dir(root)); parent = root; links = []
        for segment in ('etc', 'reader-workbench'):
            child = os.open(segment, flags, dir_fd=parent); fds.append(child)
            ident = backup._id(backup._dir(child)); links.append((parent, segment, child, ident)); parent = child
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent); fds.append(fd)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_gid != 0 or before.st_nlink != 1
                or stat.S_IMODE(before.st_mode) != mode or not 0 < before.st_size <= max_size or not backup._known_xattrs(fd)):
            _fail()
        content = backup._read(fd, before)
        if (backup._content_id(os.fstat(fd)) != backup._content_id(before)
                or backup._content_id(os.stat(name, dir_fd=parent, follow_symlinks=False)) != backup._content_id(before)):
            _fail()
        for upper, segment, child, ident in links:
            if (backup._id(backup._dir(child)) != ident
                    or backup._id(os.stat(segment, dir_fd=upper, follow_symlinks=False)) != ident):
                _fail()
        if backup._id(backup._dir(root)) != root_id or backup._id(os.stat('/', follow_symlinks=False)) != root_id:
            _fail()
        return content
    finally:
        for fd in reversed(fds):
            os.close(fd)


def _signature(data, signature, public_key):
    if not hasattr(os, 'memfd_create'):
        _fail()
    binary = os.lstat('/usr/bin/openssl')
    if (not stat.S_ISREG(binary.st_mode) or binary.st_uid != 0 or binary.st_gid != 0
            or binary.st_mode & 0o6022 or not binary.st_mode & 0o111):
        _fail()
    fds = []
    try:
        for name, body in (('reader-owner-key', public_key), ('reader-owner-review', data), ('reader-owner-signature', signature)):
            fd = os.memfd_create(name, os.MFD_CLOEXEC); fds.append(fd)
            view = memoryview(body)
            while view:
                n = os.write(fd, view)
                if n <= 0:
                    _fail()
                view = view[n:]
            os.lseek(fd, 0, os.SEEK_SET)
        result = subprocess.run(['/usr/bin/openssl', 'pkeyutl', '-verify', '-pubin', '-keyform', 'DER',
                                 '-inkey', '/proc/self/fd/%d' % fds[0], '-rawin',
                                 '-in', '/proc/self/fd/%d' % fds[1], '-sigfile', '/proc/self/fd/%d' % fds[2]],
                                pass_fds=tuple(fds), stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                env={'PATH': '/usr/bin:/bin', 'LANG': 'C', 'LC_ALL': 'C'},
                                timeout=5, check=False)
        if result.returncode != 0:
            _fail()
    finally:
        for fd in fds:
            os.close(fd)


class _ReplayStore:
    """Root-controlled append-only store. No automatic initialization or repair."""
    def __init__(self):
        self.fds = []; self.links = []
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            self.root = os.open('/', flags); self.fds.append(self.root)
            self.root_id = backup._id(backup._dir(self.root)); parent = self.root
            for segment in ('var', 'lib', 'reader-workbench', 'host-review-replay'):
                child = os.open(segment, flags, dir_fd=parent); self.fds.append(child)
                ident = backup._id(backup._dir(child, segment == 'host-review-replay'))
                self.links.append((parent, segment, child, ident)); parent = child
            self.directory = parent; self.mount_id = backup._mount(parent)
            self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
            self.fds.append(self.lock); self.lock_id = backup._id(backup._file(self.lock, 0o600, True))
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB); self.check()
        except Exception:
            self.close(); raise

    def check(self):
        if backup._id(backup._dir(self.root)) != self.root_id or backup._id(os.stat('/', follow_symlinks=False)) != self.root_id:
            _fail()
        for upper, segment, child, ident in self.links:
            if (backup._id(backup._dir(child, segment == 'host-review-replay')) != ident
                    or backup._id(os.stat(segment, dir_fd=upper, follow_symlinks=False)) != ident):
                _fail()
        if (backup._mount(self.directory) != self.mount_id or backup._id(backup._file(self.lock, 0o600, True)) != self.lock_id
                or backup._id(os.stat('.lock', dir_fd=self.directory, follow_symlinks=False)) != self.lock_id):
            _fail()

    def read_all(self, owner_key):
        self.check(); names = sorted(os.listdir(self.directory))
        if '.lock' not in names or len(names) > 10001:
            _fail()
        names.remove('.lock'); records = []; seen = set(); previous = '0' * 64; floor = 0
        for index, name in enumerate(names, 1):
            if not _RECORD.fullmatch(name) or name != 'review-%08d.json' % index:
                _fail()
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self.directory)
            try:
                before = backup._file(fd, 0o600); raw = backup._read(fd, before)
                if (backup._content_id(os.fstat(fd)) != backup._content_id(before)
                        or backup._content_id(os.stat(name, dir_fd=self.directory, follow_symlinks=False)) != backup._content_id(before)):
                    _fail()
            finally:
                os.close(fd)
            value = json.loads(raw.decode('ascii'), object_pairs_hook=writer._unique)
            keys = {'format', 'sequence', 'scope', 'nonce', 'ownerPublicKeySha256', 'reviewSha256', 'observedAtMs', 'previousSha256'}
            if (type(value) is not dict or set(value) != keys or value['format'] != 'reader-host-review-consumed/1'
                    or type(value['sequence']) is not int or value['sequence'] != index or value['scope'] not in ('writers', 'postgres', 'runner', 'production-runner', 'host-attestation', 'fence-holder', 'network-fence', 'media-fence', 'media-provision', 'clone-gate', 'pg-provision', 'pg-import', 'reader-freeze', 'cutover-release', 'source-release', 'restart-window', 'restart-restore', 'retire-window', 'state-provision')
                    or value['ownerPublicKeySha256'] != owner_key or type(value['nonce']) is not str or not _HASH.fullmatch(value['nonce'])
                    or value['nonce'] in seen or type(value['reviewSha256']) is not str or not _HASH.fullmatch(value['reviewSha256'])
                    or type(value['observedAtMs']) is not int or value['observedAtMs'] < floor
                    or value['previousSha256'] != previous or raw != _canonical(value) + b'\n'):
                _fail()
            seen.add(value['nonce']); floor = value['observedAtMs']; previous = hashlib.sha256(raw).hexdigest(); records.append(value)
        self.check()
        return records, seen, previous, floor

    def consume(self, scope, nonce, owner_key, review_hash, observed):
        records, seen, previous, floor = self.read_all(owner_key)
        if nonce in seen or observed < floor or len(records) >= 10000:
            _fail()
        item = {'format': 'reader-host-review-consumed/1', 'sequence': len(records) + 1,
                'scope': scope, 'nonce': nonce, 'ownerPublicKeySha256': owner_key,
                'reviewSha256': review_hash, 'observedAtMs': observed, 'previousSha256': previous}
        body = _canonical(item) + b'\n'; name = 'review-%08d.json' % item['sequence']
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=self.directory)
        try:
            view = memoryview(body)
            while view:
                n = os.write(fd, view)
                if n <= 0: _fail()
                view = view[n:]
            backup._file(fd, 0o600); os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(self.directory); self.check()
        latest, _, _, _ = self.read_all(owner_key)
        if len(latest) != len(records) + 1 or latest[-1] != item:
            _fail()
        return item

    def close(self):
        for fd in reversed(self.fds):
            os.close(fd)
        self.fds = []


def consume_host_approval(scope, generation, writer_policy_hash, pg_policy_hash, expected_owner_key):
    """Consume the independently signed review before a destructive host step.

    Caller must pass policy facts from verified, host-controlled configuration.
    No caller parameter may choose a key, path, executable or trust anchor; the
    key fingerprint is bound into that policy and its pre-provisioned genesis.
    State-store rollback by trusted root cannot be detected by this component.
    """
    host_peer._host_namespace(); backup._security_visibility()
    if (scope not in ('writers', 'postgres', 'runner', 'production-runner', 'fence-holder', 'network-fence', 'media-fence', 'media-provision', 'clone-gate', 'pg-provision', 'pg-import', 'reader-freeze', 'cutover-release', 'source-release', 'restart-window', 'restart-restore', 'retire-window', 'state-provision') or any(type(x) is not str or not _HASH.fullmatch(x)
            for x in (generation, writer_policy_hash, pg_policy_hash, expected_owner_key))):
        _fail()
    public_key = _read_file('owner-key.der', 0o644, 44)
    if (len(public_key) != 44 or not public_key.startswith(_KEY_PREFIX)
            or hashlib.sha256(public_key).hexdigest() != expected_owner_key):
        _fail()
    raw = _read_file({'writers':'writer-approval.json','postgres':'postgres-approval.json','runner':'runner-approval.json','production-runner':'production-runner-approval.json','fence-holder':'fence-holder-approval.json','network-fence':'network-fence-approval.json','media-fence':'media-fence-approval.json','media-provision':'fresh-media-approval.json','clone-gate':'clone-gate-approval.json','pg-provision':'fresh-pg-approval.json','pg-import':'pg-import-approval.json','reader-freeze':'reader-freeze-approval.json','cutover-release':'cutover-release-approval.json','source-release':'source-release-approval.json','restart-window':'restart-window-approval.json','restart-restore':'restart-restore-approval.json','retire-window':'retire-window-approval.json','state-provision':'state-provision-approval.json'}[scope], 0o600, 8192)
    review = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    keys = {'format', 'scope', 'generation', 'writerPolicySha256', 'pgPolicySha256',
            'ownerPublicKeySha256', 'nonce', 'issuedAtMs', 'expiresAtMs', 'signature'}
    if (type(review) is not dict or set(review) != keys or review['format'] != 'reader-host-quarantine-review/1'
            or review['scope'] != scope or review['generation'] != generation
            or review['writerPolicySha256'] != writer_policy_hash or review['pgPolicySha256'] != pg_policy_hash
            or review['ownerPublicKeySha256'] != expected_owner_key or type(review['nonce']) is not str or not _HASH.fullmatch(review['nonce'])
            or type(review['issuedAtMs']) is not int or type(review['expiresAtMs']) is not int
            or review['issuedAtMs'] < 0 or review['expiresAtMs'] <= review['issuedAtMs']
            or review['expiresAtMs'] - review['issuedAtMs'] > _MAX_TTL or type(review['signature']) is not str
            or not re.fullmatch(r'[A-Za-z0-9_-]{86}', review['signature'])):
        _fail()
    try:
        signature = base64.urlsafe_b64decode(review['signature'] + '==')
        if len(signature) != 64 or base64.urlsafe_b64encode(signature).decode('ascii').rstrip('=') != review['signature']:
            _fail()
    except (ValueError, TypeError):
        _fail()
    unsigned = {key: value for key, value in review.items() if key != 'signature'}
    data = _DOMAIN + _canonical(unsigned); _signature(data, signature, public_key)
    observed = time.time_ns() // 1_000_000
    if observed < review['issuedAtMs'] or observed >= review['expiresAtMs']:
        _fail()
    store = _ReplayStore()
    try:
        store.consume(scope, review['nonce'], expected_owner_key, hashlib.sha256(data + signature).hexdigest(), observed)
        # Expiry after durable consumption is a failed action, never a reason to
        # unconsume the nonce. The host controller must request a fresh review.
        after = time.time_ns() // 1_000_000
        if after < observed or after >= review['expiresAtMs']:
            _fail()
    finally:
        store.close()
    return {'scope': scope, 'reviewConsumed': True, 'reviewSha256':hashlib.sha256(data + signature).hexdigest(), 'nonce':review['nonce'], 'gateOpened': False, 'mayCommit': False, 'mayRelease': False}
