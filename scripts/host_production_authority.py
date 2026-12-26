#!/usr/bin/python3 -I
"""In-process authority for the separately approved fresh-clone window.

Trust boundary: host root, kernel, Docker administrators and PostgreSQL
superusers are trusted not to bypass the fixed controls. Source table locks,
clone HBA and fresh private mounts are held by their native owners; a sampling
result or a caller-supplied callback cannot instantiate a gate. Loss or
uncertainty preserves the fence and journals and prevents automatic retry.
"""
import hashlib
import json
import os
import re
import time
import datetime

_HASH = re.compile(r'^[a-f0-9]{64}$')
_UUID = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
_ACTIVE = None
_CANDIDATE = None
class HostProductionGateUnavailable(RuntimeError):
    pass


class _CloneGate:
    def __init__(self, session, policy, policy_sha, source_identity):
        self.session = session; self.policy = policy; self.policy_sha = policy_sha
        self.source_identity = source_identity; self.pid = os.getpid(); self.failed = False; self.observer = None


def _policy():
    import host_quarantine_approval as approval
    import host_writer_quarantine as writer
    raw = approval._read_file('clone-gate.json', 0o600, 8192)
    value = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    fields = {'format','generation','writerPolicySha256','runnerPolicySha256','profileSha256',
              'sourceDumpSha256','sourceFreezeGeneration','windowGeneration','trustModel'}
    if (type(value) is not dict or set(value) != fields or value.get('format') != 'reader-clone-gate-policy/1'
            or any(type(value[k]) is not str or not _HASH.fullmatch(value[k]) for k in
                   ('generation','writerPolicySha256','runnerPolicySha256','profileSha256','sourceDumpSha256','sourceFreezeGeneration'))
            or type(value['windowGeneration']) is not str or not _UUID.fullmatch(value['windowGeneration'])
            or value['trustModel'] != 'single-host-root-docker-pg-superuser-trusted'):
        raise HostProductionGateUnavailable('Clone gate policy is unavailable.')
    return value, hashlib.sha256(raw).hexdigest()


def _source_identity(source):
    names = ('generation','windowGeneration','sourceContainerId','databaseOid','systemIdentifier','snapshotId',
             'freezeStartedAt','sourceDumpSha256','sourceDumpBytes','sourceLockSetSha256','liveBackendPid',
             'liveBackendStartEpochMicros','holderPid','holderStartTicks')
    if (type(source) is not dict or source.get('format') != 'reader-source-writes-frozen/1'
            or source.get('lockHeld') is not True or source.get('sourceWritesFrozen') is not True
            or any(name not in source for name in names)):
        raise HostProductionGateUnavailable('The original Reader source lock is unavailable.')
    return tuple(source[name] for name in names)


def _check_gate(gate):
    import host_clone_pg_import as clone_pg
    import host_container_hba_control as pg_control
    import host_fresh_media_volume as fresh_media
    import host_production_diagnostics as diagnostics
    import host_production_runner as runner
    import host_quarantine_coordinator as coordinator
    import host_reader_source_freeze as source_freeze
    import host_writer_quarantine as writer
    if (type(gate) is not _CloneGate or gate is not _ACTIVE or gate.failed or gate.pid != os.getpid()
            or type(gate.session) is not coordinator.HostQuarantineSession):
        raise HostProductionGateUnavailable('Clone gate capability is unavailable.')
    policy, policy_sha = _policy(); wp, writer_sha = writer._policy()
    if (policy != gate.policy or policy_sha != gate.policy_sha or wp['generation'] != policy['generation']
            or writer_sha != policy['writerPolicySha256'] or wp['productionRunnerPolicySha256'] != policy['runnerPolicySha256']):
        raise HostProductionGateUnavailable('Clone gate review changed.')
    session = gate.session; status = session.status()
    if (status.get('generation') != policy['generation'] or status.get('writerPolicySha256') != writer_sha
            or status.get('reviewedWriterStepsAcknowledged') is not True or status.get('reviewedNetworkStepAcknowledged') is not True
            or status.get('reviewedPostgresStepsAcknowledged') is not True or status.get('reviewedMediaPathStepAcknowledged') is not True
            or session._pg_policy is None or session._postgres_result is None):
        raise HostProductionGateUnavailable('Reviewed clone isolation is unavailable.')
    source = source_freeze.require_reader_source_frozen()
    if (_source_identity(source) != gate.source_identity or source['generation'] != policy['sourceFreezeGeneration']
            or source['sourceDumpSha256'] != policy['sourceDumpSha256'] or source['windowGeneration'] != policy['windowGeneration']):
        raise HostProductionGateUnavailable('The original Reader freeze changed.')
    pg = (clone_pg.require_completed_reader_clone(observer_id=gate.observer)
          if gate.observer is not None else clone_pg.require_completed_reader_clone())
    media = fresh_media.require_fresh_media_volume()
    config, runner_sha, _, _ = runner._config()
    if (config['format'] != 'reader-production-runner/4' or runner_sha != policy['runnerPolicySha256']
            or pg.get('generation') != policy['generation'] or media.get('generation') != policy['generation']
            or pg.get('runnerPolicySha256') != runner_sha or media.get('runnerPolicySha256') != runner_sha
            or pg.get('sourceDumpSha256') != source['sourceDumpSha256'] or pg.get('sourceDumpBytes') != source['sourceDumpBytes']
            or pg.get('freshTargetVerified') is not True or media.get('freshTargetVerified') is not True
            or pg.get('containerId') != session._pg_policy['containerId'] or pg.get('databaseOid') != session._pg_policy['databaseOid']
            or pg.get('systemIdentifier') != session._pg_policy['systemIdentifier']):
        raise HostProductionGateUnavailable('Fresh clone identity or final dump changed.')
    pg_control.require_live_container_pg_fence(session._pg_policy, session._postgres_result['policySha256'], writer_sha)
    profile, _, current_writer, expires = diagnostics._review(policy['profileSha256'])
    source_map = {'readerSourceDumpSha256':'sourceDumpSha256','readerSourceDumpBytes':'sourceDumpBytes',
                  'readerSourceContainerId':'sourceContainerId','readerSourceDatabaseOid':'databaseOid',
                  'readerSourceSystemIdentifier':'systemIdentifier','readerSourceFreezeGeneration':'generation',
                  'readerSourceLockSetSha256':'sourceLockSetSha256','readerSourceBackendPid':'liveBackendPid',
                  'readerSourceBackendStartEpochMicros':'liveBackendStartEpochMicros'}
    if (current_writer != writer_sha or profile.get('format') != 'reader-production-host-profile/4'
            or profile.get('windowGeneration') != policy['windowGeneration'] or profile.get('runnerContainerId') != config['runnerId']
            or profile.get('pgContainerId') != pg['containerId'] or profile.get('mediaVolumeName') != media['volumeName']
            or any(profile.get(a) != (str(source[b]) if b == 'liveBackendPid' else source[b]) for a,b in source_map.items())):
        raise HostProductionGateUnavailable('Owner-reviewed clone profile differs from native facts.')
    if _source_identity(source_freeze.require_reader_source_frozen()) != gate.source_identity:
        raise HostProductionGateUnavailable('Original Reader lock changed.')
    return {'profileSha256':policy['profileSha256'],'runnerPolicySha256':runner_sha,'expiresAtMs':expires}


def _check_candidate(gate):
    """Only the read-only inventory preparation capability; never a gate."""
    import host_clone_pg_import as clone
    import host_container_hba_control as pg_control
    import host_fresh_media_volume as media
    import host_production_runner as runner
    import host_quarantine_coordinator as coordinator
    import host_reader_source_freeze as freeze
    import host_writer_quarantine as writer
    if (type(gate) is not _CloneGate or gate is not _CANDIDATE or gate.failed or gate.pid!=os.getpid()
            or type(gate.session) is not coordinator.HostQuarantineSession): raise HostProductionGateUnavailable('Inventory candidate unavailable.')
    wp,writer_sha=writer._policy();session=gate.session;status=session.status()
    if (status.get('generation')!=wp['generation'] or status.get('writerPolicySha256')!=writer_sha
            or any(status.get(k) is not True for k in ('reviewedWriterStepsAcknowledged','reviewedNetworkStepAcknowledged','reviewedPostgresStepsAcknowledged','reviewedMediaPathStepAcknowledged'))
            or session._pg_policy is None or session._postgres_result is None): raise HostProductionGateUnavailable('Inventory isolation unavailable.')
    source=freeze.require_reader_source_frozen()
    if _source_identity(source)!=gate.source_identity: raise HostProductionGateUnavailable('Source freeze changed.')
    pg=clone.require_completed_reader_clone(observer_id=gate.observer) if gate.observer else clone.require_completed_reader_clone()
    mv=media.require_fresh_media_volume();config,runner_sha,_,_=runner._config()
    if (config['format']!='reader-production-runner/4' or pg['generation']!=wp['generation'] or mv['generation']!=wp['generation']
            or pg['runnerPolicySha256']!=runner_sha or mv['runnerPolicySha256']!=runner_sha
            or pg['sourceDumpSha256']!=source['sourceDumpSha256'] or pg['sourceDumpBytes']!=source['sourceDumpBytes']
            or pg['containerId']!=session._pg_policy['containerId'] or pg['databaseOid']!=session._pg_policy['databaseOid']
            or pg['systemIdentifier']!=session._pg_policy['systemIdentifier'] or pg.get('freshTargetVerified') is not True
            or mv.get('freshTargetVerified') is not True or mv.get('reviewedRunnerRunning') is not False):
        raise HostProductionGateUnavailable('Inventory target changed.')
    runner._container(config)
    pg_control.require_live_container_pg_fence(session._pg_policy,session._postgres_result['policySha256'],writer_sha)
    if _source_identity(freeze.require_reader_source_frozen())!=gate.source_identity: raise HostProductionGateUnavailable('Source freeze changed.')
    return {'runnerPolicySha256':runner_sha}


def open_inventory_candidate(session):
    """Prepare a non-authorizing in-process observer for a held clone window."""
    global _CANDIDATE
    import host_reader_source_freeze as freeze
    if _ACTIVE is not None or _CANDIDATE is not None: raise HostProductionGateUnavailable('Authority already held.')
    candidate=_CloneGate(session,{},'',_source_identity(freeze.require_reader_source_frozen()));_CANDIDATE=candidate
    try: _check_candidate(candidate); return candidate
    except BaseException: candidate.failed=True;_CANDIDATE=None;raise


def close_inventory_candidate(gate):
    global _CANDIDATE
    if gate is not _CANDIDATE or gate.observer is not None: raise HostProductionGateUnavailable('Inventory candidate cannot close.')
    _check_candidate(gate);gate.failed=True;_CANDIDATE=None


def activate_reviewed_clone_gate(session):
    """Activate only in the process currently holding the reviewed clone fence.

    Both target volumes must have independent fresh-creation records, the exact
    final Reader dump must be restored while its original table lock remains
    live, and a separate one-use Owner `clone-gate` review names this policy.
    This function does not release any fence or resolve an uncertain COMMIT.
    """
    global _ACTIVE
    import host_quarantine_approval as approval
    import host_reader_source_freeze as source_freeze
    import host_writer_quarantine as writer
    if _ACTIVE is not None or _CANDIDATE is not None: raise HostProductionGateUnavailable('Clone gate already held.')
    policy, digest = _policy(); wp, writer_sha = writer._policy()
    if wp['generation'] != policy['generation'] or writer_sha != policy['writerPolicySha256']:
        raise HostProductionGateUnavailable('Clone gate policy differs from writer review.')
    candidate = _CloneGate(session,policy,digest,_source_identity(source_freeze.require_reader_source_frozen()))
    _ACTIVE = candidate
    try:
        _check_gate(candidate)
        approval.consume_host_approval('clone-gate',policy['generation'],writer_sha,digest,wp['ownerPublicKeySha256'])
        _check_gate(candidate)
        return candidate
    except BaseException:
        candidate.failed = True; _ACTIVE = None
        raise HostProductionGateUnavailable('Reviewed clone gate could not be held.') from None


def open_native_production_gate():
    gate = _ACTIVE
    assert_native_production_gate(gate)
    return gate


def assert_native_production_gate(gate):
    global _ACTIVE, _CANDIDATE
    try:
        return _check_candidate(gate) if gate is _CANDIDATE and gate is not None else _check_gate(gate)
    except BaseException:
        if type(gate) is _CloneGate: gate.failed = True
        if gate is _ACTIVE: _ACTIVE = None
        if gate is _CANDIDATE: _CANDIDATE = None
        raise HostProductionGateUnavailable('The native clone gate was lost or is unconfigured.') from None


def authorize_native_production_runner(gate, policy_sha256):
    if gate is not _ACTIVE or gate is None: raise HostProductionGateUnavailable('A reviewed production gate is required.')
    current = assert_native_production_gate(gate)
    if type(policy_sha256) is not str or policy_sha256 != current['runnerPolicySha256']:
        raise HostProductionGateUnavailable('The runner policy differs from the reviewed clone gate.')


def register_clone_inventory_observer(gate, observer_id):
    """Bind one host-created, independently verified observer to this gate."""
    assert_native_production_gate(gate)
    if type(observer_id) is not str or not _HASH.fullmatch(observer_id) or gate.observer is not None:
        raise HostProductionGateUnavailable('Clone observer identity is invalid.')
    gate.observer = observer_id
    # The clone importer independently validates the exact image, config,
    # readonly credential-only mount, network/address and stopped/running state.
    assert_native_production_gate(gate)


def finish_clone_inventory_observer(gate, observer_id):
    """Remove allowance only after the exact observer is stopped and detached."""
    import host_clone_pg_import as clone
    if type(gate) is not _CloneGate or gate not in (_ACTIVE,_CANDIDATE) or gate.observer != observer_id:
        raise HostProductionGateUnavailable('Clone observer capability is invalid.')
    clone.require_completed_reader_clone(observer_id=observer_id)
    # Rechecking without the allowance proves no observer remains on the
    # internal network. Failure leaves the gate revoked, never silently reused.
    clone.require_completed_reader_clone()
    gate.observer = None
    assert_native_production_gate(gate)


def abort_clone_inventory_observer(gate):
    """An interrupted observer invalidates the gate and preserves journals."""
    global _ACTIVE, _CANDIDATE
    if type(gate) is _CloneGate:
        gate.failed = True
    if gate is _ACTIVE:
        _ACTIVE = None
    if gate is _CANDIDATE:
        _CANDIDATE = None


def close_native_production_gate(gate):
    """Revoke this process capability only; never undo or release the fence."""
    global _ACTIVE
    if gate is _ACTIVE:
        gate.failed = True; _ACTIVE = None


def get_reviewed_attestation_context(gate, profile_sha256):
    """Return gate-owned live host evidence for an Owner-reviewed profile.

    The request identifies a review, never supplies the evidence. A future
    controller must populate this only from its authenticated pinned window,
    complete OS-enforced database/runner/media fence, and native observation
    while retaining that fence. Until then even a matching digest cannot sign.
    """
    assert_native_production_gate(gate)
    # A v4 source freeze is a live kernel lock, not a statement that cron was
    # stopped. Obtain each source/dump fact from the holder and compare it to
    # the independently Owner-reviewed profile; never accept caller facts.
    import host_production_diagnostics as diagnostics
    import host_reader_source_freeze as source_freeze
    import host_clone_pg_import as clone_pg
    import host_fresh_media_volume as fresh_media
    import host_production_runner as runner
    profile, request, policy_sha, expires = diagnostics._review(profile_sha256)
    if profile.get('format') != 'reader-production-host-profile/4':
        raise HostProductionGateUnavailable('Only a source-frozen clone can use this context.')
    source = source_freeze.require_reader_source_frozen()
    mappings = {'readerSourceDumpSha256':'sourceDumpSha256','readerSourceDumpBytes':'sourceDumpBytes',
                'readerSourceContainerId':'sourceContainerId','readerSourceDatabaseOid':'databaseOid',
                'readerSourceSystemIdentifier':'systemIdentifier','readerSourceFreezeGeneration':'generation',
                'readerSourceLockSetSha256':'sourceLockSetSha256','readerSourceBackendPid':'liveBackendPid',
                'readerSourceBackendStartEpochMicros':'liveBackendStartEpochMicros'}
    if (source.get('format') != 'reader-source-writes-frozen/1' or source.get('lockHeld') is not True
            or source.get('sourceWritesFrozen') is not True or source.get('windowGeneration') != profile.get('windowGeneration')
            or any(profile.get(expected) != (str(source.get(actual)) if actual == 'liveBackendPid' else source.get(actual))
                   for expected, actual in mappings.items())):
        raise HostProductionGateUnavailable('Source freeze or final dump differs from the reviewed profile.')
    assert_native_production_gate(gate)
    pg = clone_pg.require_completed_reader_clone(); media = fresh_media.require_fresh_media_volume()
    if (pg.get('freshTargetVerified') is not True or pg.get('restoreExitCode') != 0
            or pg.get('sourceDumpSha256') != source['sourceDumpSha256'] or pg.get('sourceDumpBytes') != source['sourceDumpBytes']
            or pg.get('containerId') != profile.get('pgContainerId') or pg.get('volumeName') != profile.get('pgVolumeName')
            or pg.get('databaseOid') != profile.get('pgDatabaseOid') or pg.get('systemIdentifier') != profile.get('pgSystemIdentifier')
            or media.get('freshTargetVerified') is not True or media.get('volumeName') != profile.get('mediaVolumeName')
            or media.get('mediaDevice') != profile.get('mediaDevice') or media.get('mediaInode') != profile.get('mediaInode')
            or pg.get('generation') != media.get('generation') or pg.get('runnerPolicySha256') != media.get('runnerPolicySha256')):
        raise HostProductionGateUnavailable('Clone target observations differ from the reviewed profile.')
    clone_facts = diagnostics.collect_clone_native_facts(gate, profile, pg, media)['fields']
    inventory = diagnostics.observe_clone_database_inventory(gate, profile)
    private_source = diagnostics.observe_authenticated_private_source(gate, profile)
    assert_native_production_gate(gate)
    if diagnostics._review(profile_sha256) != (profile, request, policy_sha, expires):
        raise HostProductionGateUnavailable('Owner review changed while collecting host facts.')
    after = source_freeze.require_reader_source_frozen()
    stable = set(mappings.values()) | {'format','lockHeld','sourceWritesFrozen','windowGeneration',
                                       'snapshotId','freezeStartedAt','holderPid','holderStartTicks'}
    if (any(after.get(key) != source.get(key) for key in stable)
            or type(after.get('observedAt')) is not str or after['observedAt'] < source['observedAt']):
        raise HostProductionGateUnavailable('Source lock observation changed.')
    observed = {**clone_facts, **inventory, **private_source,
                **{expected:(str(after[actual]) if actual == 'liveBackendPid' else after[actual]) for expected,actual in mappings.items()},
                'windowGeneration':after['windowGeneration']}
    # The stable target fingerprint is independently computed from the actual
    # observed values, rather than trusting the state marker's matching copy.
    stable_keys = ('daemonId','composeProject','pgDatabase','pgDatabaseOid','pgSystemIdentifier','pgRole',
                   'pgVolumeName','pgVolumeIdentitySha256','pgVolumeDestination','mediaVolumeName',
                   'mediaVolumeIdentitySha256','mediaDestination','stateVolumeName','stateVolumeIdentitySha256',
                   'stateDestination','stateStoreId')
    import host_media_attestation as attestation
    stable_digest = hashlib.sha256(b'reader-production-stable-target:v2\0' +
                                   attestation._canonical({name:observed[name] for name in stable_keys})).hexdigest()
    if stable_digest != observed.get('stableTargetFingerprint'):
        raise HostProductionGateUnavailable('Observed stable target differs from its state marker.')
    # These fields are Owner-reviewed operation authorizations, not host
    # observations; their exact values are covered by the signed profile.
    scoped = {'prepare':('approvedPreparePlanSha256','expectedPreparedSchemaSha256','preparePublicProjectionSha256','prepareSequenceStateSha256'),
              'read-only-plan':('planningKind','planningInputSha256'),
              'apply':('approvedRestorePlanSha256','preparedCheckpointSha256'),
              'reconcile':('checkpointKind','checkpointOperationId','checkpointSha256','priorRunnerContainerId','priorBackendPid',
                           'priorBackendStartEpochMicros','priorPostmasterStartEpochMicros','priorRunnerStopped','priorBackendAbsent','activeReleaseTransactions',
                           'priorRunnerHostPid','priorRunnerStartTicks')}
    scope=profile.get('operationScope')
    if scope not in scoped:
        raise HostProductionGateUnavailable('Unknown operation scope.')
    declared={'format','operationId','operationScope','schemaStage','hashDomain',*scoped[scope]}
    extra={}
    if scope == 'reconcile':
        import host_docker_runner_binding as docker
        prior=profile.get('priorRunnerContainerId')
        if type(prior) is not str or not _HASH.fullmatch(prior) or prior!=profile.get('runnerContainerId'):
            raise HostProductionGateUnavailable('Prior runner identity is invalid.')
        config,runner_policy_sha,_,_=runner._config()
        records=runner._Intent(profile['operationId'],config['runnerId'],runner_policy_sha)
        try:
            old=records.completed.get(profile.get('checkpointOperationId'))
            finished=old.get('finished') if type(old) is dict else None
            if (type(finished) is not dict or finished.get('runnerId')!=prior
                    or finished.get('runnerHostPid')!=profile.get('priorRunnerHostPid')
                    or finished.get('runnerStartTicks')!=profile.get('priorRunnerStartTicks')):
                raise HostProductionGateUnavailable('Prior runner process lacks a completed stage record.')
        finally: records.close()
        stopped=json.loads(docker._exec(['container','inspect','--format','{{json .State.Running}}',prior]).strip())
        if stopped is not False: raise HostProductionGateUnavailable('Prior runner remains active.')
        stopped_at=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
        pid=profile.get('priorBackendPid'); start=profile.get('priorBackendStartEpochMicros')
        if (type(pid) is not str or not re.fullmatch(r'[1-9][0-9]{0,9}',pid) or type(start) is not str
                or not re.fullmatch(r'[1-9][0-9]{0,18}',start)
                or profile.get('priorPostmasterStartEpochMicros') != pg['postmasterStartEpochMicros']):
            raise HostProductionGateUnavailable('Prior backend identity is invalid.')
        sql=("SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE (pid="+pid+
             " AND (extract(epoch from backend_start)*1000000)::numeric(30,0)::text='"+start+
             "') OR application_name LIKE 'reader-production-%'")
        if clone_pg._query(pg['containerId'],sql)!='0':
            raise HostProductionGateUnavailable('Prior release backend remains active.')
        absent_at=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
        if (profile.get('priorRunnerStopped') is not True or profile.get('priorBackendAbsent') is not True
                or profile.get('activeReleaseTransactions') != 0):
            raise HostProductionGateUnavailable('Reconciliation status differs from observation.')
        extra={'priorRunnerStopObservedAt':stopped_at,'priorBackendAbsentObservedAt':absent_at}
    missing=set(profile)-set(observed)-declared
    unexpected=set(observed)-(set(profile)-declared)
    if missing or unexpected or any(profile.get(k)!=v for k,v in observed.items()):
        raise HostProductionGateUnavailable('Unobserved or mismatched clone facts: '+','.join(sorted(missing|unexpected)))
    assert_native_production_gate(gate)
    final_source=source_freeze.require_reader_source_frozen()
    if any(final_source.get(key)!=source.get(key) for key in stable):
        raise HostProductionGateUnavailable('Original Reader lock changed before signing.')
    now=time.time_ns()//1_000_000
    if now>=expires: raise HostProductionGateUnavailable('Owner review expired.')
    end=min(expires,now+120000)
    iso=lambda value:datetime.datetime.fromtimestamp(value/1000,datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')
    evidence={**observed,**{key:profile[key] for key in declared if key!='format'},
              'format':'reader-production-host-attestation/4','profileSha256':profile_sha256,'nonce':os.urandom(32).hex(),
              'issuedAt':iso(now),'expiresAt':iso(end),'windowOpenedAt':final_source['freezeStartedAt'],
              'sourceFreezeObservedAt':final_source['observedAt'],'sourceFreezeWindowGeneration':final_source['windowGeneration'],
              'sourceWritesFrozen':True,**extra}
    assert_native_production_gate(gate)
    return evidence
