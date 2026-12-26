#!/usr/bin/python3 -I
"""Fixed-input native production runner launcher; currently disabled.

A native host gate is required BEFORE loading configuration, touching files or
contacting Docker. Current open_native_production_gate unconditionally refuses.
The independently pinned launcher policy, Owner approval, source hashes and
write-ahead intent do not themselves grant a migration capability or fence.
"""
import fcntl
import base64
import hashlib
import json
import os
import re
import selectors
import stat
import subprocess
import time

import host_docker_runner_binding as binding
import host_hba_backup as backup
import host_maintenance_journal as journal_module
import host_production_authority as native
import host_quarantine_approval as approval
import host_release_peer as peer
import host_release_service as status_service
import host_production_gate_service as gate_service_module
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$')
_INPUT_HOST = '/var/lib/reader-workbench/production-input'
_SECRET_HOST = '/run/reader-workbench/production-secrets'
_CONTROL_HOST = '/run/reader-release-control'
_MEDIA_WRITE_ALIAS = '/run/reader-workbench/private-media/volume'


class ProductionLauncherError(RuntimeError):
    pass


def _fail():
    raise ProductionLauncherError('Production runner unavailable or independently authorized fence missing.')


def _validate_completed_stages(stages, runner_id, policy_hash):
    for stage in stages.values():
        if set(stage)!={'intent','started','finished'}: _fail()
        intent,started,finished=stage['intent'],stage['started'],stage['finished']
        if (set(intent)!={'format','generation','policySha256','runnerId','sourceSha256','envelopeSha256','operationId'}
                or set(started)!={'format','runnerId','operationId'}
                or set(finished)!={'format','runnerId','runnerHostPid','runnerStartTicks','profileSha256','runnerSucceeded','operationId'}
                or intent['format']!='reader-production-runner-intent/1' or started['format']!='reader-production-runner-start-requested/1'
                or finished['format']!='reader-production-stage-finished/1' or finished['runnerSucceeded'] is not True
                or intent['runnerId']!=started['runnerId'] or started['runnerId']!=finished['runnerId']
                or intent['runnerId']!=runner_id or intent['policySha256']!=policy_hash
                or intent['operationId']!=started['operationId'] or started['operationId']!=finished['operationId']
                or any(type(intent[k]) is not str or not _HASH.fullmatch(intent[k]) for k in ('generation','policySha256','runnerId','sourceSha256','envelopeSha256'))
                or type(finished['profileSha256']) is not str or not _HASH.fullmatch(finished['profileSha256'])
                or any(type(finished[k]) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}',finished[k]) for k in ('runnerHostPid','runnerStartTicks'))): _fail()


def _config():
    writer_policy, writer_hash = writer._policy()
    raw = approval._read_file('production-runner.json', 0o600, 8192)
    digest = hashlib.sha256(raw).hexdigest()
    value = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    keys = {'format', 'generation', 'runnerId', 'runnerName', 'runnerImage', 'networkName',
            'mediaVolume', 'stateVolume', 'sourceSha256', 'envelopeSha256'}
    if type(value) is not dict: _fail()
    if value.get('format') == 'reader-production-runner/4': keys.remove('envelopeSha256')
    stage_enabled = value.get('format') in ('reader-production-runner/2', 'reader-production-runner/3', 'reader-production-runner/4')
    if stage_enabled: keys.add('stageVolume')
    if value.get('format') in ('reader-production-runner/3', 'reader-production-runner/4'): keys.add('interaction')
    if (set(value) != keys or value.get('format') not in ('reader-production-runner/1', 'reader-production-runner/2', 'reader-production-runner/3', 'reader-production-runner/4')
            or value['format'] in ('reader-production-runner/3', 'reader-production-runner/4') and value.get('interaction') != 'topic-write-review'
            or value['generation'] != writer_policy['generation'] or digest != writer_policy['productionRunnerPolicySha256']
            or type(value['runnerId']) is not str or not _HASH.fullmatch(value['runnerId'])
            or type(value['runnerImage']) is not str or not re.fullmatch(r'sha256:[a-f0-9]{64}', value['runnerImage'])
            or any(type(value[k]) is not str or not _NAME.fullmatch(value[k]) for k in ('runnerName', 'networkName', 'mediaVolume', 'stateVolume'))
            or value['mediaVolume'] == value['stateVolume']
            or stage_enabled and (type(value['stageVolume']) is not str or not _NAME.fullmatch(value['stageVolume']) or value['stageVolume'] in (value['mediaVolume'], value['stateVolume']))
            or any(type(value[k]) is not str or not _HASH.fullmatch(value[k]) for k in (('sourceSha256',) if value.get('format') == 'reader-production-runner/4' else ('sourceSha256', 'envelopeSha256')))):
        _fail()
    return value, digest, writer_policy, writer_hash


def _input_hash(name, limit):
    if name not in ('source.rwbfp', 'envelope.json'):
        _fail()
    directory = os.open(_INPUT_HOST, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        parent = os.fstat(directory)
        if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_gid != 101
                or stat.S_IMODE(parent.st_mode) != 0o750 or not backup._known_xattrs(directory)):
            _fail()
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
        try:
            before = os.fstat(fd)
            if (not stat.S_ISREG(before.st_mode) or before.st_uid != 100 or before.st_nlink != 1
                    or before.st_mode & 0o077 or not 0 < before.st_size <= limit or not backup._known_xattrs(fd)):
                _fail()
            digest = hashlib.sha256(); remaining = before.st_size
            while remaining:
                part = os.read(fd, min(1048576, remaining))
                if not part: _fail()
                digest.update(part); remaining -= len(part)
            if (os.read(fd, 1) or writer._identity(os.fstat(fd)) != writer._identity(before)
                    or writer._identity(os.stat(name, dir_fd=directory, follow_symlinks=False)) != writer._identity(before)
                    or writer._identity(os.fstat(directory)) != writer._identity(parent)):
                _fail()
            return digest.hexdigest()
        finally:
            os.close(fd)
    finally:
        os.close(directory)


def _secret_files():
    # This operation checks identities and modes only, never reads secret bytes.
    directory = os.open(_SECRET_HOST, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        parent = os.fstat(directory)
        if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_gid != 101
                or stat.S_IMODE(parent.st_mode) != 0o750 or not backup._known_xattrs(directory)):
            _fail()
        for name in ('master', 'database'):
            item = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if (not stat.S_ISREG(item.st_mode) or item.st_uid != 100 or item.st_nlink != 1
                    or stat.S_IMODE(item.st_mode) != 0o600 or not 0 < item.st_size <= 30002):
                _fail()
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
            try:
                if writer._identity(os.fstat(fd)) != writer._identity(item) or not backup._known_xattrs(fd):
                    _fail()
            finally:
                os.close(fd)
    finally:
        os.close(directory)


def _container(value, running_expected=False):
    if type(running_expected) is not bool: _fail()
    fmt = ('{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}\t{{json .HostConfig.RestartPolicy.Name}}'
           '\t{{json .Config.Entrypoint}}\t{{json .Config.Cmd}}\t{{json .Config.Env}}\t{{json .Config.User}}'
           '\t{{json .HostConfig.ReadonlyRootfs}}\t{{json .HostConfig.Privileged}}\t{{json .HostConfig.NetworkMode}}'
           '\t{{json .HostConfig.PidMode}}\t{{json .HostConfig.IpcMode}}\t{{json .HostConfig.CapDrop}}\t{{json .HostConfig.CapAdd}}'
           '\t{{json .HostConfig.SecurityOpt}}\t{{json .HostConfig.Devices}}\t{{json .HostConfig.DeviceRequests}}'
           '\t{{json .HostConfig.PortBindings}}\t{{json .Mounts}}\t{{json .Config.OpenStdin}}\t{{json .Config.StdinOnce}}\t{{json .Config.Tty}}')
    result = binding._exec(['container', 'inspect', '--format', fmt, value['runnerId']])
    items = [json.loads(x) for x in result.rstrip('\n').split('\t')]
    if len(items) != 24: _fail()
    (identifier, name, image, running, restart, entry, cmd, env, user, readonly, privileged, network,
     pid_mode, ipc_mode, dropped, added, security, devices, requests, ports, mounts, stdin_open, stdin_once, tty) = items
    if (identifier != value['runnerId'] or name != '/' + value['runnerName'] or image != value['runnerImage']
            or running is not running_expected or restart != 'no' or entry != ['/bin/sh']
            or cmd != ['/app/release-production/launcher.sh'] or user != '100:101' or readonly is not True
            or privileged is not False or network != value['networkName'] or pid_mode not in ('', 'private')
            or ipc_mode not in ('', 'private') or dropped != ['ALL'] or added not in (None, [])
            or type(security) is not list or not any(x in ('no-new-privileges', 'no-new-privileges:true') for x in security)
            or devices not in (None, []) or requests not in (None, []) or ports not in (None, {})
            or tty is not False or type(stdin_open) is not bool or type(stdin_once) is not bool
            or value['format'] in ('reader-production-runner/3', 'reader-production-runner/4') and (not stdin_open or not stdin_once)):
        _fail()
    if type(env) is not list or len(env) > 32: _fail()
    names = set()
    for item in env:
        if type(item) is not str or '=' not in item: _fail()
        key, _ = item.split('=', 1)
        if key not in status_service._ALLOWED_ENV or key in names: _fail()
        names.add(key)
    if type(mounts) is not list or len(mounts) != (6 if value['format'] in ('reader-production-runner/2', 'reader-production-runner/3', 'reader-production-runner/4') else 5): _fail()
    actual = []
    for item in mounts:
        if type(item) is not dict: _fail()
        actual.append((item.get('Type'), item.get('Name') if item.get('Type') == 'volume' else item.get('Source'),
                       item.get('Destination'), item.get('RW')))
    expected = [('bind', _MEDIA_WRITE_ALIAS, '/app/var/media', True) if value['format'] == 'reader-production-runner/4' else ('volume', value['mediaVolume'], '/app/var/media', True),
                ('volume', value['stateVolume'], '/run/reader-release-state', True),
                ('bind', _INPUT_HOST, '/run/reader-production-input', False),
                ('bind', _SECRET_HOST, '/run/reader-production-secrets', False),
                ('bind', _CONTROL_HOST, '/run/reader-release-control', False)]
    if value['format'] in ('reader-production-runner/2', 'reader-production-runner/3', 'reader-production-runner/4'):
        expected.append(('volume', value['stageVolume'], '/run/reader-media-stage', True))
    if sorted(actual) != sorted(expected): _fail()


class _Intent:
    def __init__(self, operation_id=None, runner_id=None, policy_hash=None):
        self.operation_id=operation_id
        if operation_id is not None and (type(operation_id) is not str or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',operation_id)): _fail()
        self.fds = []; self.links = []
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            self.root = os.open('/', flags); self.fds.append(self.root); self.root_id = backup._id(backup._dir(self.root)); parent = self.root
            for part in ('var', 'lib', 'reader-workbench', 'production-runner'):
                child = os.open(part, flags, dir_fd=parent); self.fds.append(child)
                ident = backup._id(backup._dir(child, part == 'production-runner')); self.links.append((parent, part, child, ident)); parent = child
            self.directory = parent; self.mount_id = backup._mount(parent)
            self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
            self.fds.append(self.lock); self.lock_id = backup._id(backup._file(self.lock, 0o600, True))
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB); self.check()
            names=sorted(os.listdir(parent))
            if operation_id is None:
                if names != ['.lock']: _fail()
            else:
                if '.lock' not in names: _fail()
                stages={}
                for name in names:
                    if name=='.lock': continue
                    match=re.fullmatch(r'(intent|started|finished)-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json',name)
                    if not match or match[2]==operation_id: _fail()
                    fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=parent)
                    try:
                        before=backup._file(fd,0o600,limit=4096);raw=backup._read(fd,before)
                        if (backup._content_id(os.fstat(fd))!=backup._content_id(before)
                                or backup._content_id(os.stat(name,dir_fd=parent,follow_symlinks=False))!=backup._content_id(before)): _fail()
                        value=json.loads(raw.decode('ascii'),object_pairs_hook=writer._unique)
                        if (type(value) is not dict or value.get('operationId')!=match[2]
                                or raw!=(json.dumps(value,sort_keys=True,separators=(',',':'))+'\n').encode('ascii')): _fail()
                        stages.setdefault(match[2],{})[match[1]]=value
                    finally: os.close(fd)
                _validate_completed_stages(stages,runner_id,policy_hash)
                self.completed=stages
        except Exception:
            self.close(); raise

    def check(self):
        if backup._id(backup._dir(self.root)) != self.root_id or backup._id(os.stat('/', follow_symlinks=False)) != self.root_id: _fail()
        for upper, part, child, ident in self.links:
            if backup._id(backup._dir(child, part == 'production-runner')) != ident or backup._id(os.stat(part, dir_fd=upper, follow_symlinks=False)) != ident: _fail()
        if (backup._mount(self.directory) != self.mount_id or backup._id(backup._file(self.lock, 0o600, True)) != self.lock_id
                or backup._id(os.stat('.lock', dir_fd=self.directory, follow_symlinks=False)) != self.lock_id): _fail()

    def write(self, name, data):
        if name not in ('intent.json', 'started.json', 'finished.json') or self.operation_id is None and name=='finished.json': _fail()
        if self.operation_id is not None:
            name=name[:-5]+'-'+self.operation_id+'.json'
            data={**data,'operationId':self.operation_id}
        self.check(); body = (json.dumps(data, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        if len(body) > 4096: _fail()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=self.directory)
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

    def close(self):
        for fd in reversed(self.fds): os.close(fd)
        self.fds = []


def _write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        if written <= 0: _fail()
        view = view[written:]


def _copy_media_candidate(gate, config, result):
    """Deliver only this run's bounded unsigned candidate to root custody."""
    import host_media_quarantine as paths
    import host_production_diagnostics as diagnostics
    names={'mediaCandidateSha256','mediaCandidateBytes','mediaCandidateOperationId','mediaCandidateUnreferencedCount'}
    if not names.intersection(result): return
    if (not names.issubset(result) or result.get('ok') is not True or result.get('scope')!='read-only-plan'
            or type(result['mediaCandidateSha256']) is not str or not _HASH.fullmatch(result['mediaCandidateSha256'])
            or type(result['mediaCandidateBytes']) is not int or not 0<result['mediaCandidateBytes']<=32*1024*1024
            or type(result['mediaCandidateOperationId']) is not str or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',result['mediaCandidateOperationId'])
            or type(result['mediaCandidateUnreferencedCount']) is not int or not 0<=result['mediaCandidateUnreferencedCount']<=100000): _fail()
    profile,_,_,_=diagnostics._review(gate.policy['profileSha256']);op=result['mediaCandidateOperationId']
    if profile.get('operationId')!=op or profile.get('operationScope')!='read-only-plan' or profile.get('planningKind')!='prepare': _fail()
    _container(config);native.assert_native_production_gate(gate)
    volume=json.loads(binding._exec(['volume','inspect','--format','{{json .}}',config['stageVolume']]),object_pairs_hook=writer._unique)
    path='/var/lib/docker/volumes/'+config['stageVolume']+'/_data'
    if (type(volume) is not dict or volume.get('Name')!=config['stageVolume'] or volume.get('Driver')!='local'
            or volume.get('Scope')!='local' or volume.get('Mountpoint')!=path or volume.get('Options') not in (None,{}) or os.path.realpath(path)!=path): _fail()
    source=paths._open_root_controlled_path(path);destination=None
    try:
        destination=paths._open_root_controlled_path('/var/lib/reader-workbench/media-candidates')
        src=os.fstat(source);dst=backup._dir(destination,True)
        if (not stat.S_ISDIR(src.st_mode) or src.st_uid!=100 or src.st_gid!=101 or stat.S_IMODE(src.st_mode)!=0o700 or not backup._known_xattrs(source)): _fail()
        backup._mount(source,('ext4','xfs'));backup._mount(destination,('ext4','xfs'))
        name='media-review-'+op+'.json';fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=source)
        try:
            item=os.fstat(fd)
            if (not stat.S_ISREG(item.st_mode) or item.st_uid!=100 or item.st_gid!=101 or item.st_nlink!=1
                    or stat.S_IMODE(item.st_mode)!=0o600 or item.st_size!=result['mediaCandidateBytes'] or not backup._known_xattrs(fd)): _fail()
            body=backup._read(fd,item)
            if (hashlib.sha256(body).hexdigest()!=result['mediaCandidateSha256'] or backup._content_id(os.fstat(fd))!=backup._content_id(item)
                    or backup._content_id(os.stat(name,dir_fd=source,follow_symlinks=False))!=backup._content_id(item)): _fail()
            value=json.loads(body.decode('utf8'),object_pairs_hook=writer._unique)
            keys={'format','operationId','packetId','packetPlaintextSha256','sourceMediaInventorySha256','targetIdentitySha256','targetFiles','sourceFiles','authorization'}
            if (type(value) is not dict or set(value)!=keys or value['format']!='reader-production-media-review-candidate/1'
                    or value['operationId']!=op or value['authorization']!='not-granted' or value['packetId']!=profile.get('artifactId')
                    or value['packetPlaintextSha256']!=profile.get('plaintextSha256') or value['targetIdentitySha256']!=profile.get('stableTargetFingerprint')
                    or type(value['sourceMediaInventorySha256']) is not str or not _HASH.fullmatch(value['sourceMediaInventorySha256'])
                    or value['targetFiles']!=[] or type(value['sourceFiles']) is not list or len(value['sourceFiles'])>100000): _fail()
            key_re=re.compile(r'^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)$');seen=set();unreferenced=0
            for entry in value['sourceFiles']:
                if (type(entry) is not dict or set(entry)!={'storageKey','size','sha256','requiresReview'} or type(entry['storageKey']) is not str
                        or not key_re.fullmatch(entry['storageKey']) or entry['storageKey'] in seen or type(entry['size']) is not int
                        or not 0<=entry['size']<=9007199254740991 or type(entry['sha256']) is not str or not _HASH.fullmatch(entry['sha256'])
                        or type(entry['requiresReview']) is not bool): _fail()
                seen.add(entry['storageKey']);unreferenced+=int(entry['requiresReview'])
            if unreferenced!=result['mediaCandidateUnreferencedCount']: _fail()
            native.assert_native_production_gate(gate);_container(config)
            out=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=destination)
            try:
                _write_all(out,body);backup._file(out,0o600,limit=32*1024*1024);os.fsync(out)
            finally: os.close(out)
            os.fsync(destination)
            if (backup._content_id(os.fstat(fd))!=backup._content_id(item) or backup._id(os.fstat(destination))!=backup._id(dst)): _fail()
            native.assert_native_production_gate(gate)
        finally: os.close(fd)
    finally:
        os.close(source)
        if destination is not None: os.close(destination)


def _line_object(raw):
    if len(raw) > 16384: _fail()
    try:
        value = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    except Exception:
        _fail()
    if type(value) is not dict: _fail()
    return value


def _challenge(value):
    fields = {'format', 'operationId', 'bindingFingerprint', 'leaseSha256', 'executionSha256',
              'placementIntentSha256', 'expiresNoLaterThan'}
    if (set(value) != fields or value.get('format') != 'reader-production-topic-write-challenge/1'
            or type(value['operationId']) is not str
            or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', value['operationId'])
            or any(type(value[k]) is not str or not _HASH.fullmatch(value[k]) for k in
                   ('bindingFingerprint', 'leaseSha256', 'executionSha256', 'placementIntentSha256'))
            or type(value['expiresNoLaterThan']) is not str
            or not re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z', value['expiresNoLaterThan'])):
        _fail()
    return value


def _decision(raw, challenge):
    value = _line_object(raw)
    fields = {'format', 'operationId', 'bindingFingerprint', 'leaseSha256', 'executionSha256',
              'placementIntentSha256', 'issuedAt', 'expiresAt', 'nonce', 'ownerSignature', 'hostSignature'}
    if (set(value) != fields or value.get('format') != 'reader-production-topic-write-review/1'
            or any(value.get(k) != challenge[k] for k in ('operationId', 'bindingFingerprint', 'leaseSha256', 'executionSha256', 'placementIntentSha256'))
            or type(value['nonce']) is not str or not _HASH.fullmatch(value['nonce'])
            or any(type(value[k]) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{86}', value[k]) for k in ('ownerSignature', 'hostSignature'))
            or any(type(value[k]) is not str or not re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z', value[k]) for k in ('issuedAt', 'expiresAt'))):
        _fail()
    # Re-serialize compactly without sorting, as required by runner stdin.
    return (json.dumps(value, separators=(',', ':'), ensure_ascii=False) + '\n').encode('utf8')


def _countersign_topic_write(gate, config, challenge, raw):
    """Countersign only a live Owner decision bound to authenticated staging.

    The runner's challenge is not authority. Re-open the pinned state volume,
    authenticate its MAC journal and two prior independent approvals, and keep
    the native gate alive throughout; no recovery or automatic retry occurs.
    """
    import host_cutover_release as cutover
    import host_media_attestation as attest
    import host_media_quarantine as paths
    import host_media_observer as observer
    import host_production_diagnostics as diagnostics
    import host_production_bootstrap as bootstrap
    native.assert_native_production_gate(gate)
    profile,_,_,_=diagnostics._review(gate.policy['profileSha256'])
    if (profile.get('operationScope')!='apply' or profile.get('operationId')!=challenge['operationId']
            or not getattr(gate,'media_claim_signed',False) or challenge['bindingFingerprint']!=getattr(gate,'media_binding_fingerprint',None)): _fail()
    claim=getattr(gate,'media_claim',None)
    if (type(claim) is not dict or claim.get('scope')!='apply' or claim.get('operationId')!=challenge['operationId']
            or claim.get('sourceFingerprint')!=profile.get('sourceCapabilityFingerprint')
            or claim.get('stableTargetFingerprint')!=profile.get('stableTargetFingerprint')): _fail()
    value=_line_object(raw)
    fields=('format','operationId','bindingFingerprint','leaseSha256','executionSha256','placementIntentSha256','issuedAt','expiresAt','nonce')
    if (set(value)!=set(fields)|{'ownerSignature'} or value.get('format')!='reader-production-topic-write-review/1'
            or any(value.get(k)!=challenge[k] for k in ('operationId','bindingFingerprint','leaseSha256','executionSha256','placementIntentSha256'))
            or type(value.get('nonce')) is not str or not _HASH.fullmatch(value['nonce'])): _fail()
    start,end,limit=attest._time(value['issuedAt']),attest._time(value['expiresAt']),attest._time(challenge['expiresNoLaterThan'])
    now=time.time_ns()//1000000
    if not start<=now<end<=limit or end-start>900000 or end>attest._time(claim['expiresAt']): _fail()
    owner=approval._read_file('owner-key.der',0o644,44);host=approval._read_file('host-public-key.der',0o644,44);policy,_=writer._policy()
    if len(owner)!=44 or len(host)!=44 or owner==host or hashlib.sha256(owner).hexdigest()!=policy['ownerPublicKeySha256']: _fail()
    body={k:value[k] for k in fields}
    payload=b'reader-workbench:production-topic-write-review:v1\0'+json.dumps(body,separators=(',',':'),ensure_ascii=True).encode('ascii')
    approval._signature(payload,attest._signature(value['ownerSignature']),owner)
    volume=json.loads(binding._exec(['volume','inspect','--format','{{json .}}',config['stateVolume']]),object_pairs_hook=writer._unique)
    state_path='/var/lib/docker/volumes/'+config['stateVolume']+'/_data'
    if (type(volume) is not dict or volume.get('Name')!=config['stateVolume'] or volume.get('Driver')!='local'
            or volume.get('Scope')!='local' or volume.get('Mountpoint')!=state_path or volume.get('Options') not in (None,{})
            or os.path.realpath(state_path)!=state_path): _fail()
    directory=paths._open_root_controlled_path(state_path);master=cutover._master()
    try:
        st=os.fstat(directory)
        if (st.st_uid!=100 or st.st_gid!=101 or stat.S_IMODE(st.st_mode)!=0o700 or str(st.st_dev)!=profile['stateDevice']
                or str(st.st_ino)!=profile['stateInode'] or not backup._known_xattrs(directory)): _fail()
        backup._mount(directory,('ext4','xfs'));mac=hashlib.sha256(master).digest();op=challenge['operationId']
        names=sorted(n for n in os.listdir(directory) if re.fullmatch(r'lease-[0-9]{10}\.json',n));previous=None;lease=None
        if not names or len(names)>100000 or any(name!='lease-%010d.json'%i for i,name in enumerate(names)): _fail()
        for index,name in enumerate(names):
            item,digest=cutover._record(directory,name,mac)
            if (item.get('format')!='reader-production-release-lease-record/2' or item.get('sequence')!=index
                    or item.get('previousLeaseSha256')!=previous or item.get('stateStoreId')!=profile['stateStoreId']
                    or item.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint']
                    or item.get('stableTargetFingerprint')!=profile['stableTargetFingerprint']): _fail()
            previous=digest
            if item.get('operationId')==op:
                if lease is not None: _fail()
                lease=item
        if previous!=challenge['leaseSha256'] or lease is None or lease.get('operationScope')!='apply' or lease.get('runnerContainerId')!=config['runnerId']: _fail()
        joint,joint_sha=cutover._record(directory,'topic-media-joint-'+op+'.json',mac)
        placement,placement_sha=cutover._record(directory,'topic-media-intent-'+op+'.json',mac)
        execution,execution_sha=cutover._record(directory,'topic-execution-'+op+'.json',mac)
        precommit,precommit_sha=cutover._record(directory,'topic-precommit-'+op+'.json',mac)
        if (execution_sha!=challenge['executionSha256'] or placement_sha!=challenge['placementIntentSha256']
                or joint.get('format')!='reader-production-topic-media-joint/1' or joint.get('operationId')!=op
                or joint.get('stateStoreId')!=profile['stateStoreId'] or joint.get('leaseSha256')!=challenge['leaseSha256']
                or joint.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint'] or joint.get('stableTargetFingerprint')!=profile['stableTargetFingerprint']
                or joint.get('mediaBindingFingerprint')!=challenge['bindingFingerprint'] or joint.get('executionSha256')!=execution_sha
                or joint.get('precommitSha256')!=precommit_sha or joint.get('mediaPlanSha256')!=claim.get('planSha256')
                or joint.get('authorization')!='not-granted' or joint.get('transaction')!='not-started' or joint.get('media')!='not-installed'
                or placement.get('format')!='reader-production-topic-media-placement-intent/1' or placement.get('operationId')!=op
                or placement.get('stateStoreId')!=profile['stateStoreId'] or placement.get('leaseSha256')!=challenge['leaseSha256']
                or placement.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint'] or placement.get('stableTargetFingerprint')!=profile['stableTargetFingerprint']
                or placement.get('jointSha256')!=joint_sha or placement.get('mediaBindingFingerprint')!=challenge['bindingFingerprint']
                or placement.get('mediaPlanSha256')!=claim.get('planSha256') or placement.get('pending')!=joint.get('pending')
                or placement.get('authorization')!='not-granted' or placement.get('transaction')!='not-started'
                or placement.get('mediaObservationAtCreation')!='before-placement'
                or execution.get('format')!='reader-production-topic-execution-record/1' or execution.get('operationId')!=op
                or execution.get('leaseSha256')!=challenge['leaseSha256'] or execution.get('authorization')!='not-granted' or execution.get('execution')!='not-started'
                or precommit.get('format')!='reader-production-topic-precommit-record/1' or precommit.get('operationId')!=op
                or precommit.get('leaseSha256')!=challenge['leaseSha256'] or precommit.get('executionSha256')!=execution_sha
                or precommit.get('authorization')!='not-granted' or precommit.get('transaction')!='not-started'): _fail()
        planned=execution.get('intent');pending=joint.get('pending')
        if (type(planned) is not dict or type(pending) is not dict or planned.get('executionOperationId')!=op
                or planned.get('sourceOperationId')!=joint.get('sourceOperationId') or planned.get('sourceFingerprint')!=claim['sourceFingerprint']
                or planned.get('stableTargetFingerprint')!=claim['stableTargetFingerprint'] or planned.get('mediaPlanSha256')!=claim['planSha256']
                or planned.get('topicReviewReceiptSha256')!=joint.get('topicReviewReceiptSha256')
                or planned.get('topicSignedReviewSha256')!=joint.get('topicSignedReviewSha256')
                or any(planned.get(a)!=claim.get(b) for a,b in (('databaseBeforeSha256','databaseBeforeSha256'),('databaseAfterSha256','databaseAfterSha256'),('mediaBeforeSha256','mediaBeforeSha256'),('mediaAfterSha256','mediaAfterSha256')))
                or any(pending.get(a)!=claim.get(b) for a,b in (('beforeDatabaseSha256','databaseBeforeSha256'),('afterDatabaseSha256','databaseAfterSha256'),('beforeMediaSha256','mediaBeforeSha256'),('afterMediaSha256','mediaAfterSha256')))
                or precommit.get('draft',{}).get('executionIntentSha256')!=cutover._fingerprint(planned)): _fail()
        topic=planned.get('topic')
        if type(topic) is not dict: _fail()
        expected_draft={'format':'reader-production-topic-commit-pending/1','executionIntentSha256':cutover._fingerprint(planned),
            'databaseBeforeSha256':planned['databaseBeforeSha256'],'databaseAfterSha256':planned['databaseAfterSha256'],
            'publicBeforeSha256':topic['beforePublicSha256'],'publicAfterSha256':topic['afterPublicSha256'],
            'mediaBeforeSha256':planned['mediaBeforeSha256'],'mediaAfterSha256':planned['mediaAfterSha256'],
            'sequenceBefore':topic['sequenceBefore'],'sequenceAfter':topic['sequenceAfter'],
            'sequencePhase':'after-confirmed-commit-only','authorization':'not-granted','commitStatus':'not-attempted'}
        if precommit.get('draft')!=expected_draft: _fail()
        review,review_sha=cutover._signed_pair(execution.get('review'),b'reader-workbench:production-topic-execution-review:v1\0',['format','intentSha256','issuedAt','expiresAt','nonce'],owner,host)
        if (review.get('format')!='reader-production-topic-execution-review/1' or review.get('intentSha256')!=cutover._fingerprint(planned) or review_sha!=execution.get('reviewSha256')): _fail()
        cutover._nonce(directory,profile,'execution',op,review,{'sourceOperationId':joint['sourceOperationId'],'intentSha256':cutover._fingerprint(planned),'reviewSha256':review_sha},execution.get('replayKey'))
        source_op=joint.get('sourceOperationId')
        if type(source_op) is not str or not attest._UUID.fullmatch(source_op) or source_op==op: _fail()
        proposal_receipt,proposal_sha=cutover._record(directory,'topic-review-'+source_op+'.json',mac)
        signature,signature_sha=cutover._record(directory,'topic-signature-'+source_op+'.json',mac)
        proposal,proposal_intent_sha=cutover._record(directory,'topic-intent-'+source_op+'.json',mac)
        proposal_pending,_=cutover._record(directory,'topic-pending-'+source_op+'.json',mac)
        topic=planned.get('topic')
        if (type(topic) is not dict or proposal_sha!=joint.get('topicReviewReceiptSha256') or signature_sha!=joint.get('topicSignedReviewSha256')
                or proposal_receipt.get('format')!='reader-production-topic-review-receipt/1' or proposal_receipt.get('operationId')!=source_op
                or proposal_receipt.get('stateStoreId')!=profile['stateStoreId'] or proposal_receipt.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint']
                or proposal_receipt.get('stableTargetFingerprint')!=profile['stableTargetFingerprint'] or proposal_receipt.get('canApply') is not False
                or proposal_receipt.get('authorization')!='not-granted' or proposal_receipt.get('bindingSignsProjection') is not False
                or signature.get('format')!='reader-production-topic-signed-review/1' or signature.get('operationId')!=source_op
                or signature.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint'] or signature.get('stableTargetFingerprint')!=profile['stableTargetFingerprint']
                or signature.get('receiptSha256')!=proposal_sha or signature.get('authorization')!='not-granted'
                or proposal.get('format')!='reader-production-topic-proposal-intent/1' or proposal.get('operationId')!=source_op
                or proposal.get('receiptSha256')!=proposal_sha or proposal.get('signatureRecordSha256')!=signature_sha
                or proposal.get('pending')!=topic or proposal.get('authorization')!='not-granted' or proposal.get('execution')!='not-started'
                or proposal_pending.get('format')!='reader-production-topic-proposal-pending/1' or proposal_pending.get('operationId')!=source_op
                or proposal_pending.get('intentSha256')!=proposal_intent_sha or proposal_pending.get('pendingSha256')!=cutover._fingerprint(topic)
                or proposal_pending.get('commitStatus')!='not-started' or proposal_pending.get('authorization')!='not-granted'): _fail()
        proposal_review,proposal_review_sha=cutover._signed_pair(signature.get('review'),b'reader-workbench:production-topic-review:v1\0',['format','mediaBindingFingerprint','topicReviewReceiptSha256','pendingSha256','issuedAt','expiresAt','nonce'],owner,host,canonical=True)
        if (proposal_review.get('format')!='reader-production-topic-review/1' or proposal_review.get('mediaBindingFingerprint')!=signature.get('bindingFingerprint')
                or proposal_review.get('topicReviewReceiptSha256')!=proposal_sha or proposal_review.get('pendingSha256')!=cutover._fingerprint(topic)
                or proposal_review_sha!=signature.get('reviewSha256')): _fail()
        cutover._nonce(directory,profile,'review',source_op,proposal_review,{'receiptSha256':proposal_sha,'reviewSha256':proposal_review_sha},signature.get('replayKey'))
        projection=cutover._topic_chunks(directory,mac,source_op,proposal_receipt.get('leaseSha256'),proposal_receipt.get('chunkSha256'),'topic-projection','reader-production-topic-projection-chunk/1')
        if hashlib.sha256(projection).hexdigest()!=proposal_receipt.get('planBytesSha256'): _fail()
        restored=json.loads(projection.decode('utf8'),object_pairs_hook=writer._unique);transition=restored.get('topicTransition') if type(restored) is dict else None
        if (type(transition) is not dict or restored.get('planSha256')!=topic.get('approvedRestorePlanSha256')
                or restored.get('planSha256')!=proposal_receipt.get('restorePlanSha256')
                or hashlib.sha256(json.dumps({k:v for k,v in restored.items() if k!='planSha256'},separators=(',',':'),ensure_ascii=False).encode('utf8')).hexdigest()!=restored.get('planSha256')
                or cutover._fingerprint(transition)!=proposal_receipt.get('topicTransitionSha256')
                or topic.get('topicTransitionSha256')!=proposal_receipt.get('topicTransitionSha256')
                or restored.get('targetSchemaSha256')!=planned.get('targetSchemaSha256') or restored.get('targetDataSha256')!=planned.get('databaseBeforeSha256')
                or restored.get('predictedRestoredDataSha256')!=planned.get('databaseAfterSha256')
                or type(restored.get('transformations')) is not dict or restored['transformations'].get('readerFixedAt')!=planned.get('migrationTimestamp')
                or any(topic.get(k)!=transition.get(k) for k in ('beforePublicSha256','afterPublicSha256','beforePublicRowsSha256','afterPublicRowsSha256','otherPublicTablesSha256','otherSequencesSha256','sequenceBefore','sequenceAfter','sequenceChangeNonTransactional'))): _fail()
        envelope_sha,envelope=bootstrap._envelope()
        if (envelope_sha!=gate.bootstrap[1] or type(envelope) is not dict or envelope.get('format')!='reader-production-topic-envelope/1'
                or envelope.get('action') not in ('authorize-execution','execute-joint') or envelope.get('sourceOperationId')!=source_op
                or envelope.get('topicReview')!=execution.get('review')): _fail()
        media_bytes=cutover._topic_chunks(directory,mac,op,challenge['leaseSha256'],joint.get('planChunkSha256'),'topic-media-plan','reader-production-topic-media-plan-chunk/1')
        if hashlib.sha256(media_bytes).hexdigest()!=joint.get('planBytesSha256'): _fail()
        installed_plan=json.loads(media_bytes.decode('utf8'),object_pairs_hook=writer._unique)
        if (type(envelope.get('mediaEnvelope')) is not dict or type(installed_plan) is not dict
                or installed_plan.get('planSha256')!=claim['planSha256']
                or installed_plan!=envelope['mediaEnvelope'].get('mediaPlan')): _fail()
        native.assert_native_production_gate(gate);media=observer.require_reviewed_media_facts(profile)
        if media.get('mediaInventorySha256')!=claim['mediaBeforeSha256'] or media.get('mediaStagePresent') is not False: _fail()
        private=bytearray(approval._read_file('host-signing-key.der',0o600,48))
        try:
            if len(private)!=48 or not bytes(private).startswith(attest._PKCS8_PREFIX) or attest._crypto('public',private)!=host: _fail()
            signature=attest._crypto('sign',private,payload)
        finally:
            for i in range(len(private)):private[i]=0
        native.assert_native_production_gate(gate)
        if time.time_ns()//1000000>=end: _fail()
        return {**value,'hostSignature':base64.urlsafe_b64encode(signature).decode('ascii').rstrip('=')}
    finally:
        for i in range(len(master)):master[i]=0
        os.close(directory)


def _relay_topic_write(gate, config, intent, store):
    """Forward one bounded signed decision over FDs 0/1, never private keys.

    Docker and root remain trusted. A lost attach, timeout or malformed frame
    does not imply the runner stopped or a DB outcome: retain the host journal
    and fence, do not retry automatically. The gate is rechecked during wait.
    """
    binding._socket()
    control = gate_service_module.ProductionGateService(gate, config, store)
    command = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', '--config', '/dev/null',
               'container', 'start', '--attach', '--interactive', config['runnerId']]
    try:
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   env={'PATH':'/usr/bin:/bin', 'DOCKER_CONFIG':'/dev/null', 'LANG':'C', 'LC_ALL':'C'},
                                   bufsize=0, close_fds=True)
    except Exception:
        control.close(); raise
    selector = selectors.DefaultSelector(); challenge = None; final = None; response_sent = False; completed = False
    output = b''; user = b''; stderr_count = 0; deadline = time.monotonic() + 11 * 60
    try:
        intent.write('started.json', {'format':'reader-production-runner-start-requested/1', 'runnerId':config['runnerId']})
        selector.register(process.stdout, selectors.EVENT_READ, 'stdout')
        selector.register(process.stderr, selectors.EVENT_READ, 'stderr')
        selector.register(control.server, selectors.EVENT_READ, 'control-listener')
        while True:
            native.assert_native_production_gate(gate); intent.check()
            if time.monotonic() >= deadline: _fail()
            for key, _ in selector.select(1):
                if key.data == 'control-listener':
                    conn = control.accept(); selector.unregister(control.server)
                    selector.register(conn, selectors.EVENT_READ, 'control')
                    continue
                if key.data == 'control':
                    control.serve_one()
                    if control.finished: selector.unregister(key.fileobj)
                    continue
                data = os.read(key.fd, 16385)
                if key.data == 'stderr':
                    if not data: selector.unregister(key.fileobj); continue
                    stderr_count += len(data)
                    if stderr_count > 65536: _fail()
                elif key.data == 'stdout':
                    if not data: selector.unregister(key.fileobj); continue
                    output += data
                    if len(output) > 16384: _fail()
                    while b'\n' in output:
                        line, output = output.split(b'\n', 1); value = _line_object(line)
                        if challenge is None:
                            challenge = _challenge(value)
                            _write_all(1, (json.dumps(challenge, separators=(',', ':')) + '\n').encode('utf8'))
                            selector.register(0, selectors.EVENT_READ, 'decision')
                        else:
                            required = {'ok', 'scope', 'status', 'operationId', 'topicMediaJointSha256', 'topicMediaPlacementIntentSha256', 'topicWriteAuthorizationSha256'}
                            allowed = required | {'pendingSha256', 'sequenceIntentSha256', 'sequenceDoneSha256', 'phase', 'commitAcknowledged', 'code', 'stageCleanup'}
                            statuses = ('write-authorization-held', 'commit-acknowledged-sequence-advanced-fence-held', 'commit-acknowledged-sequence-unchanged-fence-held', 'sequence-unconfirmed', 'commit-unconfirmed', 'incomplete-fence-retained')
                            if (not response_sent or final is not None or not required <= set(value) <= allowed or type(value.get('ok')) is not bool
                                    or value.get('scope') != 'topic-review' or value.get('status') not in statuses
                                    or value['ok'] != (value['status'] in statuses[:3])
                                    or value.get('operationId') != challenge['operationId']
                                    or any(type(value[k]) is not str or not _HASH.fullmatch(value[k]) for k in ('topicMediaJointSha256', 'topicMediaPlacementIntentSha256', 'topicWriteAuthorizationSha256'))
                                    or any(k in value and (type(value[k]) is not str or not _HASH.fullmatch(value[k])) for k in ('pendingSha256', 'sequenceIntentSha256', 'sequenceDoneSha256'))
                                    or 'commitAcknowledged' in value and type(value['commitAcknowledged']) is not bool
                                    or 'phase' in value and (type(value['phase']) is not str or not re.fullmatch(r'[a-z][a-z0-9-]{0,63}', value['phase']))
                                    or 'code' in value and value['code'] != 'production_release_incomplete'
                                    or 'stageCleanup' in value and value['stageCleanup'] != 'review-required'
                                    or value['topicMediaPlacementIntentSha256'] != challenge['placementIntentSha256']): _fail()
                            final = value
                else:
                    if not data: _fail()
                    user += data
                    if len(user) > 16384: _fail()
                    if b'\n' in user:
                        line, remaining = user.split(b'\n', 1)
                        if remaining.strip(): _fail()
                        signed = _countersign_topic_write(gate, config, challenge, line)
                        response = _decision(json.dumps(signed,separators=(',', ':')).encode('utf8'), challenge)
                        native.assert_native_production_gate(gate); intent.check()
                        _write_all(process.stdin.fileno(), response); process.stdin.close(); response_sent = True
                        selector.unregister(0)
            if process.poll() is not None:
                if any(key.data in ('stdout', 'stderr') for key in selector.get_map().values()): continue
                if output or not response_sent or final is None or not control.finished or process.returncode != (0 if final['ok'] else 1): _fail()
                native.assert_native_production_gate(gate); intent.check()
                _write_all(1, (json.dumps(final, separators=(',', ':')) + '\n').encode('utf8'))
                completed = True
                return {'runnerStarted':True, 'outcome':final['status'], 'runnerSucceeded':final['ok'] and 'stageCleanup' not in final, 'intentRetained':True,
                        'automaticRetry':False, 'mayRelease':False}
    finally:
        selector.close()
        if not completed:
            # An ungraceful channel loss is not a commit outcome. Stop only the
            # reviewed container, retain every journal and keep the host fence.
            try:
                raw = binding._exec(['container','inspect','--format','{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}',config['runnerId']])
                observed = [json.loads(value) for value in raw.rstrip('\n').split('\t')]
                if len(observed) != 4 or observed[:3] != [config['runnerId'],'/'+config['runnerName'],config['runnerImage']] or type(observed[3]) is not bool: _fail()
                if observed[3]: binding._exec(['container','kill','--signal','KILL',config['runnerId']])
            except Exception:
                # Holder/systemd recovery is still required if Docker is down.
                pass
        control.close()
        # Closing attach is not proof that the container or its database work
        # stopped; the existing durable intent is retained for host review.
        if process.stdin and not process.stdin.closed: process.stdin.close()
        if process.stdout: process.stdout.close()
        if process.stderr: process.stderr.close()


def _relay_readonly_or_standard(gate, config, intent, store):
    """Run a noninteractive fixed entry with the same live gate channel.

    Its final result is a bounded runner report, not proof of a COMMIT; any
    abnormal exit, timeout or missing graceful channel finish keeps the intent.
    """
    binding._socket()
    control = gate_service_module.ProductionGateService(gate, config, store)
    command = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', '--config', '/dev/null',
               'container', 'start', '--attach', config['runnerId']]
    try:
        process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   env={'PATH':'/usr/bin:/bin', 'DOCKER_CONFIG':'/dev/null', 'LANG':'C', 'LC_ALL':'C'},
                                   bufsize=0, close_fds=True)
    except Exception:
        control.close(); raise
    selector = selectors.DefaultSelector(); output = b''; stderr_count = 0; completed = False; deadline = time.monotonic() + 11 * 60
    try:
        intent.write('started.json', {'format':'reader-production-runner-start-requested/1', 'runnerId':config['runnerId']})
        selector.register(process.stdout, selectors.EVENT_READ, 'stdout')
        selector.register(process.stderr, selectors.EVENT_READ, 'stderr')
        selector.register(control.server, selectors.EVENT_READ, 'control-listener')
        while True:
            native.assert_native_production_gate(gate); intent.check()
            if time.monotonic() >= deadline: _fail()
            for key, _ in selector.select(1):
                if key.data == 'control-listener':
                    conn = control.accept(); selector.unregister(control.server)
                    selector.register(conn, selectors.EVENT_READ, 'control'); continue
                if key.data == 'control':
                    control.serve_one()
                    if control.finished: selector.unregister(key.fileobj)
                    continue
                data = os.read(key.fd, 16385)
                if not data: selector.unregister(key.fileobj); continue
                if key.data == 'stderr':
                    stderr_count += len(data)
                    if stderr_count > 65536: _fail()
                else:
                    output += data
                    if len(output) > 16385: _fail()
            if process.poll() is not None:
                if any(key.data in ('stdout', 'stderr') for key in selector.get_map().values()): continue
                if not control.finished or not output.endswith(b'\n') or b'\n' in output[:-1]: _fail()
                result = _line_object(output[:-1])
                if type(result.get('ok')) is not bool or process.returncode != (0 if result['ok'] else 1): _fail()
                native.assert_native_production_gate(gate); intent.check()
                _copy_media_candidate(gate,config,result)
                _write_all(1, output)
                completed = True
                return {'runnerStarted':True, 'outcome':'runner-reported', 'runnerSucceeded':result['ok'] and 'stageCleanup' not in result, 'intentRetained':True,
                        'automaticRetry':False, 'mayRelease':False}
    finally:
        selector.close()
        if not completed:
            try:
                raw = binding._exec(['container','inspect','--format','{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}',config['runnerId']])
                observed = [json.loads(value) for value in raw.rstrip('\n').split('\t')]
                if len(observed) != 4 or observed[:3] != [config['runnerId'],'/'+config['runnerName'],config['runnerImage']] or type(observed[3]) is not bool: _fail()
                if observed[3]: binding._exec(['container','kill','--signal','KILL',config['runnerId']])
            except Exception:
                pass
        control.close()
        if process.stdout: process.stdout.close()
        if process.stderr: process.stderr.close()


def launch_fixed_production_runner():
    # No configuration, files, environment, secrets, clock or network are read
    # before native gate. Today this always raises. Never accept a caller gate.
    gate = native.open_native_production_gate()
    native.assert_native_production_gate(gate)
    peer._host_namespace(); backup._security_visibility()
    config, policy_hash, writer_policy, writer_hash = _config()
    native.authorize_native_production_runner(gate, policy_hash)
    store = journal_module.HostMaintenanceJournal(); intent = None
    try:
        records = status_service._genesis(store, writer_policy, writer_hash)
        if config['format'] == 'reader-production-runner/4':
            import host_production_bootstrap as bootstrap
            import host_production_diagnostics as diagnostics
            envelope_sha = bootstrap.require_assembled_bootstrap(gate)
            profile,_,_,_=diagnostics._review(gate.policy['profileSha256'])
            intent = _Intent(profile['operationId'],config['runnerId'],policy_hash)
        else:
            envelope_sha = config['envelopeSha256']
            intent = _Intent()
        if (_input_hash('source.rwbfp', 1024 * 1024 * 1024 + 32780) != config['sourceSha256']
                or _input_hash('envelope.json', 32 * 1024 * 1024) != envelope_sha):
            _fail()
        _secret_files(); _container(config)
        approval.consume_host_approval('production-runner', config['generation'], writer_hash,
                                       writer_policy['pgFencePolicySha256'], writer_policy['ownerPublicKeySha256'])
        native.assert_native_production_gate(gate)
        if _config()[1] != policy_hash or store.snapshot() != records: _fail()
        intent.write('intent.json', {'format': 'reader-production-runner-intent/1', 'generation': config['generation'],
                                     'policySha256': policy_hash, 'runnerId': config['runnerId'],
                                     'sourceSha256': config['sourceSha256'], 'envelopeSha256': envelope_sha})
        native.assert_native_production_gate(gate)
        # An uncertain start retains intent and fence. No automatic retry or
        # release; the host controller must check container and DB outcome.
        if config['format'] == 'reader-production-runner/3' or config['format'] == 'reader-production-runner/4' and gate.bootstrap[4]:
            result=_relay_topic_write(gate, config, intent, store)
        else:
            result=_relay_readonly_or_standard(gate, config, intent, store)
        if config['format']=='reader-production-runner/4':
            if result.get('runnerSucceeded') is not True: _fail()
            _container(config);native.assert_native_production_gate(gate)
            identity=gate.session._observed_runner
            if not gate.session._runner_finished or type(identity) is not tuple or len(identity)!=2: _fail()
            intent.write('finished.json',{'format':'reader-production-stage-finished/1','runnerId':config['runnerId'],
                                          'runnerHostPid':str(identity[0]),'runnerStartTicks':str(identity[1]),
                                          'profileSha256':gate.policy['profileSha256'],'runnerSucceeded':True})
            gate.stage_completed=profile['operationId']
        return result
    finally:
        if intent is not None: intent.close()
        store.close()
