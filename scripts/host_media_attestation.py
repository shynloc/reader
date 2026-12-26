#!/usr/bin/python3 -I
"""Owner-reviewed v3 host media attestation signer.

The signer requires a native continuous production gate and gate-owned current
host facts. Caller-supplied callbacks, keys, paths, and unsigned observations
cannot mint a proof. No action happens on import. A signature is not a lease,
permission to COMMIT, or permission to release the maintenance fence.
"""
import base64
import datetime
import hashlib
import json
import os
import re
import stat
import subprocess
import time

import host_hba_backup as backup
import host_media_observer as media
import host_production_authority as native
import host_quarantine_approval as approval
import host_release_peer as peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_UUID = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
_OWNER_DOMAIN = b'reader-workbench:production-owner-review:v1\0'
_HOST_DOMAIN = b'reader-workbench:production-host-attestation:v3\0'
_HOST_DOMAIN_V4 = b'reader-workbench:production-host-attestation:v4\0'
_SPKI_PREFIX = bytes.fromhex('302a300506032b6570032100')
_PKCS8_PREFIX = bytes.fromhex('302e020100300506032b657004220420')
_RUN_FIELDS = {'profileSha256','nonce','issuedAt','expiresAt','windowOpenedAt','webDrainObservedAt',
               'analyticsDrainObservedAt','readerDrainObservedAt','cronPauseObservedAt',
               'webDrainGeneration','analyticsDrainGeneration','readerDrainGeneration','cronPauseGeneration',
               'webDrained','analyticsDrained','readerDrained','cronPaused',
               'activeWebRequests','activeAnalyticsRequests','activeReaderTasks'}
_RUN_FIELDS_V4 = {'profileSha256','nonce','issuedAt','expiresAt','windowOpenedAt',
                  'sourceFreezeObservedAt','sourceFreezeWindowGeneration','sourceWritesFrozen'}

class MediaAttestationError(RuntimeError):
    pass

def _fail():
    raise MediaAttestationError('Reviewed host media attestation unavailable or refused.')

def _canonical(value):
    if type(value) is not dict or any(type(key) is not str or not key.isascii() for key in value): _fail()
    for item in value.values():
        if type(item) is str:
            if not item.isascii() or len(item) > 512: _fail()
        elif type(item) is int:
            if abs(item) > 9007199254740991: _fail()
        elif type(item) is not bool: _fail()
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')

def _time(value):
    if type(value) is not str or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z', value): _fail()
    try: return int(datetime.datetime.strptime(value, '%Y-%m-%dT%H:%M:%S.%fZ').replace(tzinfo=datetime.timezone.utc).timestamp() * 1000)
    except (OverflowError, ValueError): _fail()

def _signature(value):
    if type(value) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{86}', value): _fail()
    try: raw = base64.urlsafe_b64decode(value + '==')
    except Exception: _fail()
    if len(raw) != 64 or base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=') != value: _fail()
    return raw

def _openssl():
    st = os.lstat('/usr/bin/openssl')
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_gid != 0
            or st.st_mode & 0o6022 or not st.st_mode & 0o111 or not backup._known_xattrs('/usr/bin/openssl')): _fail()

def _crypto(operation, private, payload=b''):
    if not hasattr(os, 'memfd_create'): _fail()
    _openssl(); fds = []
    try:
        for name, contents in (('reader-host-signing-key', private), ('reader-host-attestation', payload)):
            fd = os.memfd_create(name, os.MFD_CLOEXEC); fds.append(fd)
            view = memoryview(contents)
            while view:
                count = os.write(fd, view)
                if count <= 0: _fail()
                view = view[count:]
            os.lseek(fd, 0, os.SEEK_SET)
        if operation == 'public':
            args = ['/usr/bin/openssl','pkey','-inform','DER','-in','/proc/self/fd/%d' % fds[0],'-pubout','-outform','DER']
        elif operation == 'sign':
            args = ['/usr/bin/openssl','pkeyutl','-sign','-keyform','DER','-inkey','/proc/self/fd/%d' % fds[0],'-rawin','-in','/proc/self/fd/%d' % fds[1]]
        else: _fail()
        result = subprocess.run(args, pass_fds=tuple(fds), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, env={'PATH':'/usr/bin:/bin','LANG':'C','LC_ALL':'C'}, timeout=5, check=False)
        expected = 44 if operation == 'public' else 64
        if result.returncode != 0 or len(result.stdout) != expected: _fail()
        return result.stdout
    finally:
        for fd in fds: os.close(fd)

def sign_reviewed_media_attestation():
    """Sign only native facts for the exact Owner-reviewed, fixed v3 profile."""
    peer._host_namespace(); backup._security_visibility()
    gate = native.open_native_production_gate()  # refuses before any input when unconfigured
    native.assert_native_production_gate(gate)
    policy, _ = writer._policy()
    raw = approval._read_file('host-attestation-request.json', 0o600, 65536)
    try: request = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    except Exception: _fail()
    if type(request) is not dict or set(request) != {'format','profile','ownerReview'} or request['format'] not in ('reader-host-attestation-request/3','reader-host-attestation-request/4'): _fail()
    profile, review = request['profile'], request['ownerReview']
    source_frozen = request['format'].endswith('/4')
    if type(profile) is not dict or profile.get('format') != ('reader-production-host-profile/4' if source_frozen else 'reader-production-host-profile/3') or type(review) is not dict: _fail()
    profile_sha = hashlib.sha256(_canonical(profile)).hexdigest()
    fields = {'format','profileSha256','hostPublicKeySha256','reviewId','issuedAt','expiresAt','signature'}
    if (set(review) != fields or review.get('format') != 'reader-production-owner-review/1'
            or review.get('profileSha256') != profile_sha or type(review.get('hostPublicKeySha256')) is not str
            or not _HASH.fullmatch(review['hostPublicKeySha256']) or type(review.get('reviewId')) is not str
            or not _UUID.fullmatch(review['reviewId'])): _fail()
    owner = approval._read_file('owner-key.der', 0o644, 44)
    if len(owner) != 44 or not owner.startswith(_SPKI_PREFIX) or hashlib.sha256(owner).hexdigest() != policy['ownerPublicKeySha256']: _fail()
    review_signature = _signature(review['signature']); owner_unsigned = {key:value for key,value in review.items() if key != 'signature'}
    owner_bytes = _OWNER_DOMAIN + _canonical(owner_unsigned); approval._signature(owner_bytes, review_signature, owner)
    issued, expires = _time(review['issuedAt']), _time(review['expiresAt']); now = time.time_ns() // 1_000_000
    if expires <= issued or expires-issued > 15*60*1000 or not issued <= now < expires: _fail()
    public = approval._read_file('host-public-key.der', 0o644, 44)
    private = bytearray(approval._read_file('host-signing-key.der', 0o600, 48))
    try:
        if (len(public) != 44 or not public.startswith(_SPKI_PREFIX) or hashlib.sha256(public).hexdigest() != review['hostPublicKeySha256']
                or len(private) != 48 or not bytes(private).startswith(_PKCS8_PREFIX) or _crypto('public',private) != public): _fail()
        # The native controller, not this request, supplies all live fields and
        # retains the physical fence through signing and later execution.
        evidence = native.get_reviewed_attestation_context(gate, profile_sha)
        if type(evidence) is not dict: _fail()
        extra = {'priorRunnerStopObservedAt','priorBackendAbsentObservedAt'} if profile.get('operationScope') == 'reconcile' else set()
        if (set(evidence) != (set(profile) - {'format'}) | {'format'} | (_RUN_FIELDS_V4 if source_frozen else _RUN_FIELDS) | extra
                or evidence.get('format') != ('reader-production-host-attestation/4' if source_frozen else 'reader-production-host-attestation/3') or evidence.get('profileSha256') != profile_sha
                or any(evidence.get(key) != value for key,value in profile.items() if key != 'format')): _fail()
        window = profile.get('windowGeneration')
        if source_frozen:
            if evidence.get('sourceWritesFrozen') is not True or evidence.get('sourceFreezeWindowGeneration') != window: _fail()
        elif (any(evidence.get(name) is not True for name in ('webDrained','analyticsDrained','readerDrained','cronPaused'))
                or any(type(evidence.get(name)) is not int or evidence[name] != 0 for name in ('activeWebRequests','activeAnalyticsRequests','activeReaderTasks'))
                or any(evidence.get(name) != window for name in ('webDrainGeneration','analyticsDrainGeneration','readerDrainGeneration','cronPauseGeneration'))): _fail()
        if type(evidence.get('nonce')) is not str or not _HASH.fullmatch(evidence['nonce']): _fail()
        e_issued, e_expires, opened = _time(evidence['issuedAt']), _time(evidence['expiresAt']), _time(evidence['windowOpenedAt'])
        if not issued <= e_issued < e_expires <= expires or e_expires-e_issued > 120000 or not opened <= e_issued or (not source_frozen and e_issued-opened > 120000): _fail()
        for field in (*(('sourceFreezeObservedAt',) if source_frozen else ('webDrainObservedAt','analyticsDrainObservedAt','readerDrainObservedAt','cronPauseObservedAt')),*extra):
            if not opened <= _time(evidence[field]) <= e_issued: _fail()
        if extra and _time(evidence['priorRunnerStopObservedAt']) > _time(evidence['priorBackendAbsentObservedAt']): _fail()
        media.require_reviewed_media_facts(profile)
        native.assert_native_production_gate(gate)
        signed_bytes = (_HOST_DOMAIN_V4 if source_frozen else _HOST_DOMAIN) + _canonical(evidence)
        nonce = hashlib.sha256(b'reader-host-attestation-owner-review/3\0' + review['reviewId'].encode('ascii')).hexdigest()
        store = approval._ReplayStore()
        try: store.consume('host-attestation', nonce, policy['ownerPublicKeySha256'], hashlib.sha256(owner_bytes+review_signature).hexdigest(), now)
        finally: store.close()
        if not e_issued <= time.time_ns() // 1_000_000 < e_expires: _fail()
        native.assert_native_production_gate(gate)
        signature = _crypto('sign',private,signed_bytes)
        native.assert_native_production_gate(gate)
        media.require_reviewed_media_facts(profile)
        return {**evidence,'signature':base64.urlsafe_b64encode(signature).decode('ascii').rstrip('=')}
    finally:
        for index in range(len(private)): private[index] = 0
