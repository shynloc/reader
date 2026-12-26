#!/usr/bin/python3 -I
"""Fixed native media observation for a reviewed v3 host profile.

Does not sign, grant a gate, modify data or release a maintenance fence. The
trusted host signer must independently authenticate the Owner-reviewed profile,
then call require_reviewed_media_facts before signing it. Root, kernel, Docker
socket and the fixed root-controlled policy remain trust boundaries.
"""
import hashlib
import json
import os
import re
import stat

import host_hba_backup as backup
import host_quarantine_approval as approval
import host_production_runner as runner
import host_docker_runner_binding as docker
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_UUID = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
_KEY = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)$')
_MAX_FILE = 512 * 1024 * 1024
_MAX_TOTAL = 9007199254740991

class MediaObservationError(RuntimeError):
    pass

def _fail():
    raise MediaObservationError('Reviewed media observation unavailable or changed.')

def _content_id(value):
    return (value.st_dev, value.st_ino, value.st_mode, value.st_uid, value.st_gid,
            value.st_nlink, value.st_size, value.st_mtime_ns, value.st_ctime_ns)

def _policy(profile):
    if type(profile) is not dict or profile.get('format') not in ('reader-production-host-profile/3','reader-production-host-profile/4'): _fail()
    raw = approval._read_file('media-observation.json', 0o600, 8192)
    digest = hashlib.sha256(raw).hexdigest()
    try: policy = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    except Exception: _fail()
    fields = {'format','generation','windowGeneration','volumeName','mediaPath','mediaDevice','mediaInode','mediaMode','sourceOperationId'}
    if (type(policy) is not dict or set(policy) != fields or policy['format'] != 'reader-host-media-observation/1'
            or not _HASH.fullmatch(str(profile.get('mediaObserverPolicySha256',''))) or digest != profile['mediaObserverPolicySha256']
            or not _UUID.fullmatch(str(policy['windowGeneration'])) or policy['windowGeneration'] != profile.get('windowGeneration') or policy['volumeName'] != profile.get('mediaVolumeName')
            or policy['mediaDevice'] != profile.get('mediaDevice') or policy['mediaInode'] != profile.get('mediaInode')
            or policy['mediaMode'] != profile.get('mediaMode') or type(policy['mediaPath']) is not str
            or not os.path.isabs(policy['mediaPath']) or os.path.normpath(policy['mediaPath']) != policy['mediaPath']
            or type(policy['sourceOperationId']) is not str): _fail()
    config, _, writer_policy, _ = runner._config()
    if (config['format'] not in ('reader-production-runner/2', 'reader-production-runner/3', 'reader-production-runner/4') or config['mediaVolume'] != policy['volumeName']
            or config['generation'] != policy['generation'] or writer_policy['generation'] != policy['generation']): _fail()
    if profile.get('operationScope') == 'reconcile':
        if not _UUID.fullmatch(policy['sourceOperationId']) or policy['sourceOperationId'] != profile.get('checkpointOperationId'): _fail()
    elif policy['sourceOperationId'] != '': _fail()
    # The mounted volume identity cannot be substituted by a policy-supplied path.
    try:
        result = docker._exec(['volume','inspect','--format','{{json .Mountpoint}}', policy['volumeName']])
        mountpoint = json.loads(result.strip())
    except Exception: _fail()
    if type(mountpoint) is not str or mountpoint != policy['mediaPath'] or os.path.realpath(mountpoint) != mountpoint: _fail()
    return policy, digest

def observe_media(profile):
    """Return only bounded unsigned facts; no file names, contents, paths or key."""
    if os.geteuid() != 0: _fail()
    backup._security_visibility()
    policy, digest = _policy(profile)
    path = policy['mediaPath']
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        initial = os.fstat(fd)
        if (not stat.S_ISDIR(initial.st_mode) or initial.st_uid != 100 or initial.st_gid != 101
                or stat.S_IMODE(initial.st_mode) != policy['mediaMode'] or initial.st_mode & 0o022
                or str(initial.st_dev) != policy['mediaDevice'] or str(initial.st_ino) != policy['mediaInode']): _fail()
        directory_label = backup._known_xattr_snapshot(fd)
        backup._mount(fd, ('ext4', 'xfs'))
        names = sorted(os.listdir(fd)); stage = '.reader-stage-' + policy['sourceOperationId'] if policy['sourceOperationId'] else None
        if len(names) > 100001 or any(not _KEY.fullmatch(name) and name != stage for name in names): _fail()
        stage_present = bool(stage and stage in names)
        if stage_present:
            st = os.stat(stage, dir_fd=fd, follow_symlinks=False)
            if (not stat.S_ISDIR(st.st_mode) or st.st_uid != 100 or st.st_gid != 101
                    or stat.S_IMODE(st.st_mode) != 0o700 or st.st_dev != initial.st_dev): _fail()
            stage_fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
            try:
                if _content_id(os.fstat(stage_fd)) != _content_id(st): _fail()
                backup._known_xattrs(stage_fd)
            finally: os.close(stage_fd)
        files = []; total = 0
        for name in names:
            if name == stage: continue
            before = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if (not stat.S_ISREG(before.st_mode) or before.st_uid != 100 or before.st_gid != 101
                    or stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1
                    or before.st_size < 0 or before.st_size > _MAX_FILE): _fail()
            item = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=fd)
            try:
                if _content_id(os.fstat(item)) != _content_id(before): _fail()
                item_label = backup._known_xattr_snapshot(item)
                h = hashlib.sha256(); seen = 0
                while seen < before.st_size:
                    block = os.read(item, min(1024 * 1024, before.st_size - seen))
                    if not block: _fail()
                    seen += len(block); h.update(block)
                if (os.read(item, 1) or backup._known_xattr_snapshot(item) != item_label or _content_id(os.fstat(item)) != _content_id(before)
                        or _content_id(os.stat(name, dir_fd=fd, follow_symlinks=False)) != _content_id(before)): _fail()
            finally:
                os.close(item)
            total += seen
            if total > _MAX_TOTAL: _fail()
            files.append({'storageKey': name, 'size': seen, 'sha256': h.hexdigest()})
        if (backup._known_xattr_snapshot(fd) != directory_label or sorted(os.listdir(fd)) != names or _content_id(os.fstat(fd)) != _content_id(initial)
                or _content_id(os.stat(path, follow_symlinks=False)) != _content_id(initial)
                or _policy(profile) != (policy, digest)): _fail()
        payload = json.dumps({'format':'reader-media-inventory/1','files':files}, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')
        return {'mediaObserverPolicySha256':digest,'mediaInventorySha256':hashlib.sha256(payload).hexdigest(),
                'mediaFiles':len(files),'mediaBytes':total,'mediaStagePresent':stage_present}
    finally:
        os.close(fd)

def require_reviewed_media_facts(profile):
    facts = observe_media(profile)
    if any(profile.get(key) != value for key, value in facts.items()): _fail()
    return facts
