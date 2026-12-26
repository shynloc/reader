#!/usr/bin/python3 -I
"""Gate-bound, unsigned and incomplete native observations.

The caller can identify only the digest of the fixed Owner-reviewed request;
the request cannot supply observations, a callback, paths or credentials.
These samples are not an attestation, gate, lease, or proof of a live fence.
They must never be used to infer drained traffic or a safe COMMIT.
"""
import hashlib
import json
import os
import re
import selectors
import stat
import subprocess
import time

import host_hba_backup as backup
import host_media_attestation as attestation
import host_media_observer as media
import host_pg_observer as pg
import host_production_authority as native
import host_quarantine_approval as approval
import host_release_peer as peer
import host_writer_quarantine as writer


class ProductionDiagnosticsError(RuntimeError):
    pass


def _fail():
    raise ProductionDiagnosticsError('Native host observations unavailable or changed.')


def _review(profile_sha256):
    if type(profile_sha256) is not str or not re.fullmatch(r'[a-f0-9]{64}', profile_sha256): _fail()
    policy, policy_sha = writer._policy()
    raw = approval._read_file('host-attestation-request.json', 0o600, 65536)
    try:
        request = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    except Exception:
        _fail()
    if (type(request) is not dict or set(request) != {'format', 'profile', 'ownerReview'}
            or request['format'] not in ('reader-host-attestation-request/3','reader-host-attestation-request/4')):
        _fail()
    profile, review = request['profile'], request['ownerReview']
    fields = {'format','profileSha256','hostPublicKeySha256','reviewId','issuedAt','expiresAt','signature'}
    if (type(profile) is not dict or profile.get('format') != ('reader-production-host-profile/4' if request['format'].endswith('/4') else 'reader-production-host-profile/3')
            or hashlib.sha256(attestation._canonical(profile)).hexdigest() != profile_sha256
            or type(review) is not dict or set(review) != fields
            or review.get('format') != 'reader-production-owner-review/1'
            or review.get('profileSha256') != profile_sha256
            or type(review.get('hostPublicKeySha256')) is not str
            or not attestation._HASH.fullmatch(review['hostPublicKeySha256'])
            or type(review.get('reviewId')) is not str or not attestation._UUID.fullmatch(review['reviewId'])):
        _fail()
    owner = approval._read_file('owner-key.der', 0o644, 44)
    if (len(owner) != 44 or not owner.startswith(attestation._SPKI_PREFIX)
            or hashlib.sha256(owner).hexdigest() != policy['ownerPublicKeySha256']):
        _fail()
    unsigned = {key:value for key,value in review.items() if key != 'signature'}
    approval._signature(attestation._OWNER_DOMAIN + attestation._canonical(unsigned),
                        attestation._signature(review['signature']), owner)
    issued, expires = attestation._time(review['issuedAt']), attestation._time(review['expiresAt'])
    now = time.time_ns() // 1_000_000
    if expires <= issued or expires-issued > 15*60*1000 or not issued <= now < expires: _fail()
    return profile, raw, policy_sha, expires


def collect_reviewed_diagnostic_observations(gate, profile_sha256):
    """Collect only bounded observations after native gate and Owner review.

    The returned object is intentionally not a valid host attestation. The
    native gate currently refuses before this function can read any input.
    """
    native.assert_native_production_gate(gate)
    peer._host_namespace(); backup._security_visibility()
    profile, request_raw, writer_sha, expires = _review(profile_sha256)
    native.assert_native_production_gate(gate)
    observed_pg = pg.observe()
    if (observed_pg.get('format') != 'reader-host-pg-observation/1'
            or observed_pg.get('databaseOid') != profile.get('pgDatabaseOid')
            or observed_pg.get('systemIdentifier') != profile.get('pgSystemIdentifier')
            or observed_pg.get('serverVersion') != profile.get('pgServerVersion')
            or observed_pg.get('continuousFenceVerified') is not False
            or observed_pg.get('writerQuiescenceVerified') is not False
            or type(observed_pg.get('sessions')) is not list
            or type(observed_pg.get('preparedTransactions')) is not list):
        _fail()
    native.assert_native_production_gate(gate)
    observed_media = media.require_reviewed_media_facts(profile)
    native.assert_native_production_gate(gate)
    current_profile, current_raw, current_writer, current_expiry = _review(profile_sha256)
    if (current_profile != profile or current_raw != request_raw or current_writer != writer_sha
            or current_expiry != expires or time.time_ns() // 1_000_000 >= expires):
        _fail()
    return {'format':'reader-host-diagnostic-observation/1', 'profileSha256':profile_sha256,
            'pgIdentityObserved':True, 'pgSessionCountObserved':len(observed_pg['sessions']),
            'pgPreparedCountObserved':len(observed_pg['preparedTransactions']),
            'pgSampleStartNs':observed_pg['sampleStartNs'], 'pgSampleEndNs':observed_pg['sampleEndNs'],
            'mediaInventorySha256':observed_media['mediaInventorySha256'],
            'mediaFilesObserved':observed_media['mediaFiles'], 'mediaBytesObserved':observed_media['mediaBytes'],
            'mediaStageObserved':observed_media['mediaStagePresent'],
            'webDrainProven':False, 'analyticsDrainProven':False, 'readerDrainProven':False,
            'cronPauseProven':False, 'continuousFenceVerified':False,
            'attestationComplete':False, 'mayCommit':False, 'mayRetry':False, 'mayRelease':False}


def collect_clone_native_facts(gate, profile, pg, media_provision, candidate=False):
    """Observe fixed clone, runner, media and state facts without signing.

    The reviewed profile is only compared against native observations; it is not
    used as a substitute for them. This is deliberately a partial projection:
    database inventory hashes, image bundle hash, network/volume identity
    hashes, workbench source receipt and writer-drain facts need independent
    producers before a complete host attestation can be issued.
    """
    import host_clone_pg_import as clone
    import host_clone_identity as identity
    import host_docker_runner_binding as docker
    import host_media_quarantine as media_paths
    import host_production_runner as runner
    native.assert_native_production_gate(gate)
    config, runner_policy_sha, wp, writer_sha = runner._config()
    if (config['format'] != 'reader-production-runner/4' or config['generation'] != pg['generation']
            or runner_policy_sha != pg['runnerPolicySha256'] or runner_policy_sha != media_provision['runnerPolicySha256']): _fail()
    # Fixed runner inspection verifies nonprivileged UID/GID, mount set, image,
    # no Docker socket, restart=no, readonly root and the controlled alias.
    runner._container(config, media_provision['reviewedRunnerRunning'])
    clone_policy, clone_policy_sha = clone._policy(); current_config = clone._runner_policy(clone_policy)
    if (current_config != config or clone_policy['generation'] != config['generation']
            or clone_policy['imageId'] != profile.get('pgImageId') or clone_policy['containerName'] != profile.get('pgContainerName')
            or clone_policy['networkName'] != profile.get('networkName') or clone_policy['networkId'] != profile.get('networkId')): _fail()
    server_version = clone._query(pg['containerId'], "SELECT pg_catalog.current_setting('server_version_num')")
    if not re.fullmatch(r'16[0-9]{4}', server_version): _fail()
    daemon_id = docker._exec(['info','--format','{{.ID}}']).strip()
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9:._-]{0,127}',daemon_id): _fail()
    # The reviewed original web container must be among the writers stopped by
    # the holder. Do not infer availability or rollback identity from its name.
    matches=[item for item in wp['containers'] if item['id']==profile.get('webContainerId')]
    if len(matches)!=1: _fail()
    old=matches[0]; running,restart=writer._inspect(old)
    if running or restart!='no': _fail()
    old_info=json.loads(docker._exec(['container','inspect','--format','{{json .}}',old['id']]),object_pairs_hook=writer._unique)
    labels=old_info.get('Config',{}).get('Labels',{}); ports=old_info.get('HostConfig',{}).get('PortBindings',{})
    published=ports.get('3000/tcp') if type(ports) is dict else None
    if (type(labels) is not dict or type(labels.get('com.docker.compose.project')) is not str
            or type(published) is not list or len(published)!=1 or published[0].get('HostIp') not in ('127.0.0.1','::1')
            or published[0].get('HostPort')!='5588'): _fail()
    rollback=profile.get('rollbackImageId')
    if type(rollback) is not str or not re.fullmatch(r'sha256:[a-f0-9]{64}',rollback): _fail()
    actual_rollback=json.loads(docker._exec(['image','inspect','--format','{{json .Id}}',rollback]).strip())
    if actual_rollback!=rollback: _fail()
    observed_media = media.observe_media(profile) if candidate else media.require_reviewed_media_facts(profile)
    media_path='/var/lib/docker/volumes/'+media_provision['volumeName']+'/_data'
    media_stat=os.stat(media_path,follow_symlinks=False)
    if (not stat.S_ISDIR(media_stat.st_mode) or str(media_stat.st_dev)!=media_provision['mediaDevice']
            or str(media_stat.st_ino)!=media_provision['mediaInode'] or media_stat.st_uid!=100 or media_stat.st_gid!=101): _fail()
    # State marker and directory are read from Docker's actual volume mountpoint,
    # not a path supplied by the signed request.
    raw = docker._exec(['volume','inspect','--format','{{json .}}',config['stateVolume']])
    volume = json.loads(raw, object_pairs_hook=writer._unique)
    expected_path = '/var/lib/docker/volumes/' + config['stateVolume'] + '/_data'
    if (type(volume) is not dict or volume.get('Name') != config['stateVolume'] or volume.get('Driver') != 'local'
            or volume.get('Scope') != 'local' or volume.get('Mountpoint') != expected_path
            or volume.get('Options') not in (None,{}) or os.path.realpath(expected_path) != expected_path): _fail()
    directory = media_paths._open_root_controlled_path(expected_path)
    try:
        root = os.fstat(directory)
        if (not stat.S_ISDIR(root.st_mode) or root.st_uid != 100 or root.st_gid != 101
                or stat.S_IMODE(root.st_mode) != 0o700 or not backup._known_xattrs(directory)): _fail()
        backup._mount(directory, ('ext4','xfs'))
        marker_fd = os.open('.reader-production-release-state', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
        try:
            marker = os.fstat(marker_fd)
            if (not stat.S_ISREG(marker.st_mode) or marker.st_uid != 100 or marker.st_gid != 101
                    or stat.S_IMODE(marker.st_mode) != 0o600 or marker.st_nlink != 1
                    or not 0 < marker.st_size <= 131072 or not backup._known_xattrs(marker_fd)): _fail()
            data = backup._read(marker_fd, marker)
            if (backup._content_id(os.fstat(marker_fd)) != backup._content_id(marker)
                    or backup._content_id(os.stat('.reader-production-release-state',dir_fd=directory,follow_symlinks=False)) != backup._content_id(marker)): _fail()
            parsed = json.loads(data.decode('utf8'),object_pairs_hook=writer._unique)
            if (type(parsed) is not dict or set(parsed)!={'format','stateStoreId','stableTargetFingerprint'}
                    or parsed['format']!='reader-production-release-state-marker/2'
                    or not candidate and (parsed['stateStoreId']!=profile.get('stateStoreId') or parsed['stableTargetFingerprint']!=profile.get('stableTargetFingerprint'))): _fail()
        finally: os.close(marker_fd)
        facts = {'daemonId':daemon_id,'composeProject':labels['com.docker.compose.project'],
                 'webContainerId':old['id'],'webContainerName':old['name'],'webImageId':old['image'],
                 'rollbackImageId':actual_rollback,'webPort':5588,'webRunning':False,
                 'pgContainerId':pg['containerId'],'pgContainerName':clone_policy['containerName'],
                 'pgImageId':clone_policy['imageId'],'pgVolumeName':pg['volumeName'],
                 'pgDatabaseOid':pg['databaseOid'],'pgSystemIdentifier':pg['systemIdentifier'],
                 'pgPostmasterStartEpochMicros':pg['postmasterStartEpochMicros'],'pgServerVersion':server_version,
                 'pgRunning':True,'pgHealth':'healthy','pgHost':'postgres','pgPort':5432,'pgDatabase':'reader','pgRole':'reader',
                 'pgVolumeDestination':'/var/lib/postgresql/data','pgVolumeReadWrite':True,
                 'networkId':clone_policy['networkId'],'networkName':clone_policy['networkName'],'networkDriver':'bridge',
                 'mediaVolumeName':media_provision['volumeName'],'mediaDevice':media_provision['mediaDevice'],
                 'mediaInode':media_provision['mediaInode'],'mediaUid':media_stat.st_uid,'mediaGid':media_stat.st_gid,'mediaMode':stat.S_IMODE(media_stat.st_mode),
                 'mediaDestination':'/app/var/media','mediaCanonicalPath':'/app/var/media','mediaReadWrite':True,
                 'runnerContainerId':config['runnerId'],'runnerContainerName':config['runnerName'],
                 'imageId':config['runnerImage'],'runnerRootReadOnly':True,'runnerDockerSocketMounted':False,
                 'runnerUid':100,'runnerGid':101,'stateVolumeName':config['stateVolume'],
                 'stateDevice':str(root.st_dev),'stateInode':str(root.st_ino),'stateUid':root.st_uid,'stateGid':root.st_gid,
                 'stateMode':stat.S_IMODE(root.st_mode),'stateMarkerSha256':hashlib.sha256(data).hexdigest(),
                 'stateMarkerUid':marker.st_uid,'stateMarkerGid':marker.st_gid,'stateMarkerMode':stat.S_IMODE(marker.st_mode),
                 'stateMarkerRegular':True,'stateMarkerSymlink':False,'stateMarkerLinks':marker.st_nlink,
                 'stateStoreId':parsed['stateStoreId'],'stableTargetFingerprint':parsed['stableTargetFingerprint'],
                 'stateDestination':'/run/reader-release-state','stateCanonicalPath':'/run/reader-release-state',
                 'stateMountType':'volume','statePersistent':True,'stateOnTmpfs':False,'stateReadWrite':True,
                 **observed_media, **identity.observe_clone_identities()}
        if not candidate and any(profile.get(key) != value for key,value in facts.items()): _fail()
        if backup._content_id(os.fstat(directory)) != backup._content_id(root): _fail()
    finally: os.close(directory)
    if clone._policy() != (clone_policy,clone_policy_sha) or clone._runner_policy(clone_policy) != config or runner._config()[1] != runner_policy_sha: _fail()
    native.assert_native_production_gate(gate)
    return {'format':'reader-clone-partial-native-facts/1','fields':facts,
            'writerPolicySha256':writer_sha,'attestationComplete':False,'mayCommit':False}


def observe_clone_database_inventory(gate, profile, candidate=False):
    """Run the exact bundled read-only inventory code in a fresh observer.

    Only the target identity and known schema stage are supplied to its stdin;
    the fixed database password file stays inside the container. This observes
    the clone, not the original Reader database, and cannot prove writer drains.
    """
    import host_clone_pg_import as clone
    import host_production_runner as runner
    import host_reader_source_freeze as freeze
    import host_docker_runner_binding as docker
    native.assert_native_production_gate(gate)
    config, runner_sha, _, _ = runner._config(); runner._container(config)
    before = freeze.require_reader_source_frozen(); pg = clone.require_completed_reader_clone()
    if (pg['runnerPolicySha256'] != runner_sha or pg['containerId'] != profile.get('pgContainerId')
            or before['sourceDumpSha256'] != pg['sourceDumpSha256'] or before['sourceDumpBytes'] != pg['sourceDumpBytes']
            or profile.get('schemaStage') not in ('reader6','workbench22')): _fail()
    expected = {'databaseOid':pg['databaseOid'],'systemIdentifier':pg['systemIdentifier'],
                'serverVersion':profile.get('pgServerVersion'),'postmasterStartEpochMicros':pg['postmasterStartEpochMicros'],
                'schemaStage':profile['schemaStage']}
    if (type(expected['serverVersion']) is not str or not re.fullmatch(r'16[0-9]{4}',expected['serverVersion'])
            or profile.get('pgDatabaseOid') != pg['databaseOid'] or profile.get('pgSystemIdentifier') != pg['systemIdentifier']
            or profile.get('pgPostmasterStartEpochMicros') != pg['postmasterStartEpochMicros']): _fail()
    clone_policy, _ = clone._policy()
    if clone_policy['networkName'] != config['networkName']: _fail()
    binding_raw = approval._read_file('runner-binding.json',0o600,4096)
    binding_policy = docker._policy(json.loads(binding_raw.decode('utf8'),object_pairs_hook=writer._unique))
    writer_policy, _ = writer._policy()
    if (hashlib.sha256(binding_raw).hexdigest()!=writer_policy['runnerPolicySha256']
            or binding_policy['runnerId']!=config['runnerId'] or binding_policy['postgresId']!=pg['containerId']
            or binding_policy['networkId']!=clone_policy['networkId']): _fail()
    clone._network(clone_policy,{pg['containerId']},{pg['containerId']}); runner._secret_files(); docker._socket()
    nonce=os.urandom(16).hex(); name='readerwb-inventory-'+nonce
    command=['create','--pull=never','--interactive','--name',name,'--label','reader.clone-inventory='+nonce,
             '--network',config['networkName'],'--ip',binding_policy['runnerIPv4'],'--user','100:101','--read-only','--cap-drop','ALL',
             '--security-opt','no-new-privileges','--restart','no',
             '--mount','type=bind,source=/run/reader-workbench/production-secrets/database,target=/run/reader-production-secrets/database,readonly',
             '--entrypoint','/usr/local/bin/node',config['runnerImage'],'/app/release/scripts/production-inventory-observer.js']
    observer=docker._exec(command).strip()
    if not re.fullmatch(r'[a-f0-9]{64}',observer): _fail()
    def inspect(running):
        item=json.loads(docker._exec(['container','inspect','--format','{{json .}}',observer]),object_pairs_hook=writer._unique)
        c=item.get('Config',{}); h=item.get('HostConfig',{}); m=item.get('Mounts')
        if (item.get('Id')!=observer or item.get('Name')!='/'+name or item.get('Image')!=config['runnerImage']
                or item.get('State',{}).get('Running') is not running or c.get('Labels')!={'reader.clone-inventory':nonce}
                or c.get('User')!='100:101' or c.get('Entrypoint')!=['/usr/local/bin/node']
                or c.get('Cmd')!=['/app/release/scripts/production-inventory-observer.js']
                or h.get('ReadonlyRootfs') is not True or h.get('Privileged') is not False or h.get('CapDrop')!=['ALL']
                or h.get('CapAdd') not in (None,[]) or h.get('RestartPolicy',{}).get('Name')!='no'
                or h.get('NetworkMode')!=config['networkName'] or h.get('PidMode') not in ('','private')
                or h.get('PortBindings') not in (None,{}) or h.get('Devices') not in (None,[])
                or type(h.get('SecurityOpt')) is not list or not any(x in ('no-new-privileges','no-new-privileges:true') for x in h['SecurityOpt'])
                or type(m) is not list or len(m)!=1 or m[0].get('Type')!='bind'
                or m[0].get('Source')!='/run/reader-workbench/production-secrets/database'
                or m[0].get('Destination')!='/run/reader-production-secrets/database' or m[0].get('RW') is not False): _fail()
        if running:
            net=item.get('NetworkSettings',{}).get('Networks',{}).get(config['networkName'],{})
            if net.get('NetworkID')!=binding_policy['networkId'] or net.get('IPAddress')!=binding_policy['runnerIPv4']: _fail()
    inspect(False)
    native.register_clone_inventory_observer(gate,observer)
    command=['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null','start','--attach','--interactive',observer]
    try:
        proc=subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                              env={'PATH':'/usr/bin:/bin','DOCKER_CONFIG':'/dev/null','LANG':'C','LC_ALL':'C'},bufsize=0)
    except BaseException:
        native.abort_clone_inventory_observer(gate);raise
    selector=selectors.DefaultSelector(); data=b''; stderr_count=0; ready=False; stopping=False; deadline=time.monotonic()+180
    completed=False
    try:
        proc.stdin.write((json.dumps(expected,sort_keys=True,separators=(',',':'))+'\n').encode('ascii')); proc.stdin.flush()
        selector.register(proc.stdout,selectors.EVENT_READ,'out'); selector.register(proc.stderr,selectors.EVENT_READ,'err')
        while True:
            # Before GO, the fixed observer cannot read credentials or connect.
            # Avoid racing Docker's start transition while still checking the
            # underlying holder and source lock; check the full gate at READY.
            if ready and not stopping: native.assert_native_production_gate(gate)
            else:
                gate.session.status()
                current=freeze.require_reader_source_frozen()
                if any(before.get(k)!=current.get(k) for k in ('generation','sourceDumpSha256','sourceDumpBytes','snapshotId','holderPid','holderStartTicks','liveBackendPid','liveBackendStartEpochMicros')): _fail()
            if time.monotonic()>=deadline: _fail()
            for key,_ in selector.select(1):
                chunk=os.read(key.fd,16385)
                if not chunk: selector.unregister(key.fileobj); continue
                if key.data=='err':
                    stderr_count+=len(chunk)
                    if stderr_count>16384: _fail()
                else:
                    data+=chunk
                    if len(data)>16384: _fail()
                    if not ready and b'\n' in data:
                        line,data=data.split(b'\n',1)
                        if json.loads(line.decode('ascii'),object_pairs_hook=writer._unique)!={'format':'reader-clone-inventory-ready/1'}: _fail()
                        inspect(True); clone._network(clone_policy,{pg['containerId'],observer},{pg['containerId'],observer})
                        current=freeze.require_reader_source_frozen()
                        if any(before.get(k)!=current.get(k) for k in ('generation','sourceDumpSha256','sourceDumpBytes','snapshotId','holderPid','holderStartTicks','liveBackendPid','liveBackendStartEpochMicros')): _fail()
                        native.assert_native_production_gate(gate); proc.stdin.write(b'GO\n'); proc.stdin.flush(); ready=True
                    if ready and not stopping and b'\n' in data:
                        if data.count(b'\n')!=1 or not data.endswith(b'\n'): _fail()
                        native.assert_native_production_gate(gate)
                        proc.stdin.write(b'STOP\n'); proc.stdin.flush(); proc.stdin.close(); stopping=True
            if proc.poll() is not None:
                if selector.get_map(): continue
                if proc.returncode!=0 or not ready or not stopping or not data.endswith(b'\n') or b'\n' in data[:-1]: _fail()
                break
        value=json.loads(data.decode('utf8'),object_pairs_hook=writer._unique); completed=True
    finally:
        selector.close()
        if proc.stdin and not proc.stdin.closed: proc.stdin.close()
        if proc.stdout: proc.stdout.close()
        if proc.stderr: proc.stderr.close()
        if proc.poll() is None:
            # Stop only this invocation's newly created, nonce-labelled container.
            try:
                inspect(True); docker._exec(['container','kill','--signal','KILL',observer])
            except Exception: pass
            proc.kill(); proc.wait()
        if not completed: native.abort_clone_inventory_observer(gate)
    keys={'format','databaseOid','systemIdentifier','serverVersion','postmasterStartEpochMicros','backend','stamp','publicProjectionSha256','sequenceStateSha256'}
    try:
        if (type(value) is not dict or set(value)!=keys or value['format']!='reader-clone-inventory-observation/1'
                or any(value.get(key)!=expected[key] for key in ('databaseOid','systemIdentifier','serverVersion','postmasterStartEpochMicros'))
                or type(value.get('stamp')) is not dict): _fail()
        stamp=value['stamp']
        if (stamp.get('schemaStage')!=expected['schemaStage'] or any(type(stamp.get(k)) is not str or not re.fullmatch(r'[a-f0-9]{64}',stamp[k]) for k in ('schemaSha256','dataSha256','protectedPublicSha256'))
                or not candidate and (stamp.get('schemaSha256')!=profile.get('pgSchemaSha256')
                or stamp.get('dataSha256')!=profile.get('pgDataSha256') or stamp.get('protectedPublicSha256')!=profile.get('protectedPublicSha256'))): _fail()
        after=freeze.require_reader_source_frozen()
        stable=('generation','windowGeneration','sourceContainerId','databaseOid','systemIdentifier','snapshotId','freezeStartedAt',
                'sourceDumpSha256','sourceDumpBytes','sourceLockSetSha256','liveBackendPid','liveBackendStartEpochMicros','holderPid','holderStartTicks')
        if any(before.get(key)!=after.get(key) for key in stable) or runner._config()[1]!=runner_sha: _fail()
        inspect(False); clone._network(clone_policy,{pg['containerId']},{pg['containerId']})
        native.finish_clone_inventory_observer(gate,observer)
        runner._container(config); native.assert_native_production_gate(gate)
        result={'pgSchemaSha256':stamp['schemaSha256'],'pgDataSha256':stamp['dataSha256'],
                'protectedPublicSha256':stamp['protectedPublicSha256']}
        if candidate:
            if any(type(value.get(k)) is not str or not re.fullmatch(r'[a-f0-9]{64}',value[k]) for k in ('publicProjectionSha256','sequenceStateSha256')): _fail()
            result.update(publicProjectionSha256=value['publicProjectionSha256'],sequenceStateSha256=value['sequenceStateSha256'])
        return result
    except BaseException:
        native.abort_clone_inventory_observer(gate);raise


def collect_clone_inventory_candidate(gate, schema_stage='reader6'):
    """Observe a clone only; output is not a signature or permission to write."""
    import host_clone_pg_import as clone
    native.assert_native_production_gate(gate)
    if gate is not native._CANDIDATE: _fail()
    pg=clone.require_completed_reader_clone()
    version=clone._query(pg['containerId'],"SELECT pg_catalog.current_setting('server_version_num')")
    if schema_stage not in ('reader6','workbench22'): _fail()
    profile={'schemaStage':schema_stage,'pgContainerId':pg['containerId'],'pgDatabaseOid':pg['databaseOid'],
             'pgSystemIdentifier':pg['systemIdentifier'],'pgPostmasterStartEpochMicros':pg['postmasterStartEpochMicros'],'pgServerVersion':version}
    result=observe_clone_database_inventory(gate,profile,candidate=True)
    native.assert_native_production_gate(gate)
    return {'format':'reader-clone-inventory-candidate/1',**profile,**result,'authorizationGranted':False}


def observe_authenticated_private_source(gate, profile, candidate=False):
    """Authenticate the fixed private source in a networkless, fresh observer.

    Only the encrypted source file and its master-key file are mounted; the
    observer emits the authenticated receipt projection and encrypted package
    hash, not plaintext rows, media or key. No target DB or media is mounted.
    """
    import host_docker_runner_binding as docker
    import host_production_runner as runner
    import host_reader_source_freeze as freeze
    native.assert_native_production_gate(gate)
    config, runner_sha, _, _ = runner._config(); runner._container(config); runner._secret_files()
    before=freeze.require_reader_source_frozen(); source_id=profile.get('sourceId')
    if type(source_id) is not str or not re.fullmatch(r'[a-f0-9]{64}',source_id): _fail()
    nonce=os.urandom(16).hex(); name='readerwb-source-observer-'+nonce; docker._socket()
    command=['create','--pull=never','--interactive','--name',name,'--label','reader.source-observer='+nonce,
             '--network','none','--user','100:101','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--restart','no',
             '--mount','type=bind,source=/var/lib/reader-workbench/production-input/source.rwbfp,target=/run/reader-production-input/source.rwbfp,readonly',
             '--mount','type=bind,source=/run/reader-workbench/production-secrets/master,target=/run/reader-production-secrets/master,readonly',
             '--entrypoint','/usr/local/bin/node',config['runnerImage'],'/app/release/scripts/production-source-observer.js']
    observer=docker._exec(command).strip()
    if not re.fullmatch(r'[a-f0-9]{64}',observer): _fail()
    def inspect(running):
        item=json.loads(docker._exec(['container','inspect','--format','{{json .}}',observer]),object_pairs_hook=writer._unique)
        c=item.get('Config',{}); h=item.get('HostConfig',{}); mounts=item.get('Mounts')
        if (item.get('Id')!=observer or item.get('Name')!='/'+name or item.get('Image')!=config['runnerImage']
                or item.get('State',{}).get('Running') is not running or c.get('Labels')!={'reader.source-observer':nonce}
                or c.get('User')!='100:101' or c.get('Entrypoint')!=['/usr/local/bin/node']
                or c.get('Cmd')!=['/app/release/scripts/production-source-observer.js']
                or h.get('ReadonlyRootfs') is not True or h.get('Privileged') is not False or h.get('CapDrop')!=['ALL']
                or h.get('CapAdd') not in (None,[]) or h.get('RestartPolicy',{}).get('Name')!='no'
                or h.get('NetworkMode')!='none' or h.get('PidMode') not in ('','private')
                or h.get('PortBindings') not in (None,{}) or h.get('Devices') not in (None,[])
                or type(h.get('SecurityOpt')) is not list or not any(x in ('no-new-privileges','no-new-privileges:true') for x in h['SecurityOpt'])
                or type(mounts) is not list or len(mounts)!=2): _fail()
        actual=sorted((m.get('Type'),m.get('Source'),m.get('Destination'),m.get('RW')) for m in mounts)
        expected=sorted([('bind','/var/lib/reader-workbench/production-input/source.rwbfp','/run/reader-production-input/source.rwbfp',False),
                         ('bind','/run/reader-workbench/production-secrets/master','/run/reader-production-secrets/master',False)])
        if actual!=expected: _fail()
    inspect(False)
    command=['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null','start','--attach','--interactive',observer]
    proc=subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                          env={'PATH':'/usr/bin:/bin','DOCKER_CONFIG':'/dev/null','LANG':'C','LC_ALL':'C'},bufsize=0)
    selector=selectors.DefaultSelector(); out=b''; err=0; deadline=time.monotonic()+180
    try:
        proc.stdin.write((json.dumps({'sourceId':source_id},separators=(',',':'))+'\n').encode('ascii'));proc.stdin.close()
        selector.register(proc.stdout,selectors.EVENT_READ,'out');selector.register(proc.stderr,selectors.EVENT_READ,'err')
        while True:
            native.assert_native_production_gate(gate)
            if time.monotonic()>=deadline: _fail()
            for key,_ in selector.select(1):
                chunk=os.read(key.fd,16385)
                if not chunk: selector.unregister(key.fileobj);continue
                if key.data=='err':
                    err+=len(chunk)
                    if err>16384: _fail()
                else:
                    out+=chunk
                    if len(out)>16384: _fail()
            if proc.poll() is not None:
                if selector.get_map():continue
                if proc.returncode!=0 or not out.endswith(b'\n') or b'\n' in out[:-1]: _fail()
                break
        observed=json.loads(out.decode('utf8'),object_pairs_hook=writer._unique)
    finally:
        selector.close()
        if proc.stdin and not proc.stdin.closed:proc.stdin.close()
        if proc.stdout:proc.stdout.close()
        if proc.stderr:proc.stderr.close()
        if proc.poll() is None:
            try:inspect(True);docker._exec(['container','kill','--signal','KILL',observer])
            except Exception:pass
            proc.kill();proc.wait()
    keys={'sourceId','bootId','instanceId','jobId','receiptSha256','artifactId','cipherSha256','plaintextSha256','databaseSha256','schemaSha256'}
    if (type(observed) is not dict or set(observed)!={'format','sourceSha256','review'}
            or observed['format']!='reader-private-source-observation/1' or observed['sourceSha256']!=config['sourceSha256']
            or type(observed['review']) is not dict or set(observed['review'])!=keys
            or not candidate and any(profile.get(k)!=observed['review'][k] for k in keys)): _fail()
    from host_media_attestation import _canonical
    fingerprint=hashlib.sha256(_canonical(observed['review'])).hexdigest()
    if not candidate and fingerprint!=profile.get('sourceCapabilityFingerprint'): _fail()
    after=freeze.require_reader_source_frozen()
    stable=('generation','windowGeneration','sourceContainerId','databaseOid','systemIdentifier','snapshotId','freezeStartedAt',
            'sourceDumpSha256','sourceDumpBytes','sourceLockSetSha256','liveBackendPid','liveBackendStartEpochMicros','holderPid','holderStartTicks')
    if any(before.get(k)!=after.get(k) for k in stable) or runner._config()[1]!=runner_sha: _fail()
    inspect(False); runner._container(config); native.assert_native_production_gate(gate)
    return {**observed['review'],'sourceCapabilityFingerprint':fingerprint}


def collect_clone_profile_candidate(gate):
    """Build unsigned v4 facts under held isolation; Owner fields remain explicit."""
    import host_clone_pg_import as clone
    import host_docker_runner_binding as docker
    import host_fresh_media_volume as fresh
    import host_production_runner as runner
    import host_reader_source_freeze as freeze
    native.assert_native_production_gate(gate)
    if gate is not native._CANDIDATE: _fail()
    raw=approval._read_file('profile-candidate-request.json',0o600,16384)
    request=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    scopes={'prepare':('approvedPreparePlanSha256','expectedPreparedSchemaSha256'),
            'read-only-plan':('planningKind','planningInputSha256'),
            'apply':('approvedRestorePlanSha256','preparedCheckpointSha256'),
            'reconcile':('checkpointKind','checkpointOperationId','checkpointSha256','priorRunnerContainerId','priorRunnerHostPid','priorRunnerStartTicks','priorBackendPid','priorBackendStartEpochMicros','priorPostmasterStartEpochMicros','priorRunnerStopped','priorBackendAbsent','activeReleaseTransactions')}
    if type(request) is not dict or request.get('format')!='reader-clone-profile-candidate-request/1' or request.get('operationScope') not in scopes: _fail()
    scope=request['operationScope']; declared={'sourceId','operationId','operationScope','schemaStage','hashDomain',*scopes[scope]}
    if set(request)!={'format',*declared} or any(type(request[k]) not in (str,int,bool) for k in declared): _fail()
    if not re.fullmatch(r'[a-f0-9]{64}',str(request['sourceId'])) or request['schemaStage'] not in ('reader6','workbench22'): _fail()
    before=freeze.require_reader_source_frozen();pg=clone.require_completed_reader_clone();mv=fresh.require_fresh_media_volume()
    config,_,wp,_=runner._config(); cp,_=clone._policy()
    # Identify the reviewed original web container by its fixed loopback port.
    matches=[]
    for item in wp['containers']:
        obj=json.loads(docker._exec(['container','inspect','--format','{{json .}}',item['id']]),object_pairs_hook=writer._unique)
        ports=obj.get('HostConfig',{}).get('PortBindings',{});published=ports.get('3000/tcp') if type(ports) is dict else None
        if type(published) is list and len(published)==1 and published[0].get('HostIp') in ('127.0.0.1','::1') and published[0].get('HostPort')=='5588': matches.append(item)
    if len(matches)!=1: _fail()
    media_raw=approval._read_file('media-observation.json',0o600,8192)
    mp=json.loads(media_raw.decode('utf8'),object_pairs_hook=writer._unique)
    if type(mp) is not dict: _fail()
    seed={'format':'reader-production-host-profile/4','pgImageId':cp['imageId'],'pgContainerName':cp['containerName'],
          'networkName':cp['networkName'],'networkId':cp['networkId'],'webContainerId':matches[0]['id'],
          'rollbackImageId':matches[0]['image'],'windowGeneration':before['windowGeneration'],
          'mediaObserverPolicySha256':hashlib.sha256(media_raw).hexdigest(),'mediaVolumeName':mv['volumeName'],
          'mediaDevice':mv['mediaDevice'],'mediaInode':mv['mediaInode'],'mediaMode':mp.get('mediaMode'),
          'operationScope':scope,'checkpointOperationId':request.get('checkpointOperationId','')}
    facts=collect_clone_native_facts(gate,seed,pg,mv,candidate=True)['fields']
    inventory=collect_clone_inventory_candidate(gate,request['schemaStage'])
    inventory_fields={key:inventory[key] for key in ('pgSchemaSha256','pgDataSha256','protectedPublicSha256')}
    source=observe_authenticated_private_source(gate,{'sourceId':request['sourceId']},candidate=True)
    after=freeze.require_reader_source_frozen()
    stable=('generation','windowGeneration','sourceContainerId','databaseOid','systemIdentifier','snapshotId','freezeStartedAt',
            'sourceDumpSha256','sourceDumpBytes','sourceLockSetSha256','liveBackendPid','liveBackendStartEpochMicros','holderPid','holderStartTicks')
    if any(before.get(k)!=after.get(k) for k in stable): _fail()
    mappings={'readerSourceDumpSha256':'sourceDumpSha256','readerSourceDumpBytes':'sourceDumpBytes',
              'readerSourceContainerId':'sourceContainerId','readerSourceDatabaseOid':'databaseOid',
              'readerSourceSystemIdentifier':'systemIdentifier','readerSourceFreezeGeneration':'generation',
              'readerSourceLockSetSha256':'sourceLockSetSha256','readerSourceBackendPid':'liveBackendPid',
              'readerSourceBackendStartEpochMicros':'liveBackendStartEpochMicros'}
    observations={**facts,**inventory_fields,**source,**{a:(str(after[b]) if b=='liveBackendPid' else after[b]) for a,b in mappings.items()},'windowGeneration':after['windowGeneration']}
    stable_keys=('daemonId','composeProject','pgDatabase','pgDatabaseOid','pgSystemIdentifier','pgRole','pgVolumeName','pgVolumeIdentitySha256','pgVolumeDestination','mediaVolumeName','mediaVolumeIdentitySha256','mediaDestination','stateVolumeName','stateVolumeIdentitySha256','stateDestination','stateStoreId')
    digest=hashlib.sha256(b'reader-production-stable-target:v2\0'+attestation._canonical({k:observations[k] for k in stable_keys})).hexdigest()
    if observations['stableTargetFingerprint']!=digest: _fail()
    # Owner business intent is displayed separately and does not authorize work.
    business={k:request[k] for k in declared if k!='sourceId'}
    if scope=='prepare':
        business.update(preparePublicProjectionSha256=inventory['publicProjectionSha256'],prepareSequenceStateSha256=inventory['sequenceStateSha256'])
    if any(k in observations and observations[k]!=v for k,v in business.items()): _fail()
    profile={'format':'reader-production-host-profile/4',**observations,**business}
    native.assert_native_production_gate(gate)
    return {'format':'reader-clone-profile-candidate/1','profile':profile,
            'ownerBusinessFields':sorted(k for k in declared if k!='sourceId'),'authorizationGranted':False}
