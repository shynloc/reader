#!/usr/bin/python3 -I
"""Compose separately authorized host quarantine steps without granting a gate.

The caller must be trusted host service code. Every mutating component consumes
its own scoped Owner approval before mutation. Network, PG and media also write
their own durable intent; writer quarantine relies on the consumed approval and
maintenance journal rather than a separate per-step intent. This module does
not run on import, restore services, clear journals, launch a runner, claim
full writer coverage, or authorize database/media operations.
"""
import json
import os
import host_docker_runner_binding as docker
import host_fence_lifetime as lifetime
import host_hba_backup as backup
import host_maintenance_journal as journal
import host_network_quarantine as network
import host_postgres_quarantine as postgres
import host_media_quarantine as media
import host_container_hba_control as container_postgres
import host_container_hba_snapshot as container_snapshot
import host_writer_quarantine as writers
import host_production_runner as runner


class HostQuarantineSessionError(RuntimeError):
    pass


def _fail():
    raise HostQuarantineSessionError('Host quarantine is incomplete and requires independent review.')


def stop_reviewed_runner_after_holder_loss():
    """Best-effort stop-only recovery; not a gate or a COMMIT conclusion.

    Only the container whose ID, name and image are bound to the current
    pre-existing maintenance genesis and holder intent can be killed. The
    container might already have committed; all records remain untouched.
    """
    config, runner_hash, policy, writer_hash = runner._config()
    with journal.HostMaintenanceJournal() as store:
        saved = store.snapshot()
        if (not saved or saved[0]['state'] != 'PREPARING' or saved[0]['generation'] != config['generation']
                or saved[0]['evidence'] != writer_hash or policy['productionRunnerPolicySha256'] != runner_hash):
            _fail()
        fds = []
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            root = os.open('/', flags); fds.append(root); backup._dir(root); parent = root
            for name in ('var','lib','reader-workbench','fence-lifetime'):
                child = os.open(name, flags, dir_fd=parent); fds.append(child)
                backup._dir(child, name == 'fence-lifetime'); parent = child
            fd = os.open('intent.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent); fds.append(fd)
            before = backup._file(fd, 0o600, limit=4096); raw = backup._read(fd,before)
            if (backup._content_id(os.fstat(fd)) != backup._content_id(before)
                    or backup._content_id(os.stat('intent.json',dir_fd=parent,follow_symlinks=False)) != backup._content_id(before)):
                _fail()
            value = json.loads(raw.decode('ascii'),object_pairs_hook=writers._unique)
            if (type(value) is not dict or value.get('format') != 'reader-host-fence-holder-intent/1'
                    or value.get('generation') != config['generation'] or value.get('writerPolicySha256') != writer_hash
                    or value.get('physicalFenceVerified') is not False or value.get('mayCommit') is not False):
                _fail()
        finally:
            for fd in reversed(fds): os.close(fd)
        fmt = '{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}'
        def inspect():
            parts = docker._exec(['container','inspect','--format',fmt,config['runnerId']]).rstrip('\n').split('\t')
            if len(parts) != 4: _fail()
            values = [json.loads(part) for part in parts]
            if (values[:3] != [config['runnerId'],'/'+config['runnerName'],config['runnerImage']]
                    or type(values[3]) is not bool): _fail()
            return values[3]
        if inspect():
            docker._exec(['container','kill','--signal','KILL',config['runnerId']])
        if inspect() or runner._config()[1] != runner_hash or store.snapshot() != saved:
            _fail()
        return {'runnerStoppedOrAbsent':True,'commitOutcome':'unknown','fenceRetained':True,
                'continuousFenceVerified':False,'gateOpened':False,'mayCommit':False}


class HostQuarantineSession:
    """Hold the controller lifetime while establishing four reviewed steps.

    A successful return means the individual operations returned their own
    acknowledgements in this process. It is not proof of a continuously enforced
    database or media fence. On any failure no earlier quarantine is rolled back,
    and durable approval and component journal records remain for reconciliation.
    """
    def __init__(self):
        self._holder = None
        self._closed = False
        self._failed = False
        self._writer_result = None
        self._network_result = None
        self._postgres_result = None
        self._pg_policy = None
        self._media_result = None
        self._generation = None
        self._runner_policy_hash = None
        self._observed_runner = None
        self._runner_finished = False
        phase = 'holder'
        try:
            self._holder = lifetime.HostFenceLifetime()
            first = self._holder.status()
            if (first.get('format') != 'reader-host-fence-holder-status/1'
                    or first.get('holderAlive') is not True
                    or first.get('physicalFenceVerified') is not False
                    or first.get('mayCommit') is not False
                    or first.get('mayRelease') is not False):
                _fail()
            self._generation = first['generation']
            policy, policy_hash = writers._policy()
            if policy['generation'] != self._generation:
                _fail()
            phase = 'writers'
            writer_result = writers.quarantine_reviewed_writers()
            if (writer_result.get('format') != 'reader-writer-quarantine/1'
                    or writer_result.get('generation') != self._generation
                    or writer_result.get('policySha256') != policy_hash
                    or writer_result.get('ownerApprovalVerified') is not True
                    or writer_result.get('persistentMaskRequested') is not True
                    or writer_result.get('restartDisabled') is not True
                    or writer_result.get('continuousFenceVerified') is not False
                    or writer_result.get('mayCommit') is not False):
                _fail()
            self._writer_result = writer_result
            if self._holder.status().get('generation') != self._generation:
                _fail()
            phase = 'network'
            network_result = network.install_reviewed_network_quarantine()
            if (network_result.get('format') != 'reader-host-network-fence-result/1'
                    or network_result.get('generation') != self._generation
                    or network_result.get('writerPolicySha256') != policy_hash
                    or network_result.get('kernelFilterInstalled') is not True
                    or network_result.get('physicalFenceVerified') is not False
                    or network_result.get('mayCommit') is not False):
                _fail()
            self._network_result = network_result
            if self._holder.status().get('generation') != self._generation:
                _fail()
            # Select exactly one previously reviewed policy, never a caller
            # option. Missing or ambiguous policy is a fail-closed stop.
            phase = 'postgres-policy'
            choices = []
            try:
                _, legacy_hash = postgres._read_policy()
                if legacy_hash == policy['pgFencePolicySha256']:
                    choices.append('host')
            except Exception:
                pass
            try:
                _, container_hash, _ = container_snapshot._policy()
                if container_hash == policy['pgFencePolicySha256']:
                    choices.append('container')
            except Exception:
                pass
            if len(choices) != 1:
                _fail()
            phase = 'postgres-fence'
            if choices[0] == 'container':
                self._pg_policy, checked_hash, _ = container_snapshot._policy()
                if checked_hash != policy['pgFencePolicySha256']: _fail()
                pg_result = container_postgres.install_reviewed_container_postgres_quarantine()
            else:
                pg_result = postgres.install_reviewed_postgres_quarantine()
            if (pg_result.get('format') not in ('reader-pg-fence-result/1', 'reader-container-pg-fence-result/1')
                    or pg_result.get('generation') != self._generation
                    or pg_result.get('writerPolicySha256') != policy_hash
                    or pg_result.get('policySha256') != policy['pgFencePolicySha256']
                    or pg_result.get('ownerApprovalVerified') is not True
                    or pg_result.get('hbaInstalled') is not True
                    or pg_result.get('reloadAcknowledged') is not True
                    or pg_result.get('sessionsDrained') is not True
                    or pg_result.get('continuousFenceVerified') is not False
                    or pg_result.get('mayCommit') is not False):
                _fail()
            self._postgres_result = pg_result
            if self._holder.status().get('generation') != self._generation:
                _fail()
            phase = 'media-fence'
            media_result = media.install_reviewed_media_path_readonly()
            if (media_result.get('format') != 'reader-host-media-path-restriction/1'
                    or media_result.get('generation') != self._generation
                    or media_result.get('writerPolicySha256') != policy_hash
                    or media_result.get('runnerPolicySha256') != policy['productionRunnerPolicySha256']
                    or media_result.get('hostPathReadonlyAttached') is not True
                    or media_result.get('runnerExclusiveWritable') is not False
                    or media_result.get('physicalFenceVerified') is not False
                    or media_result.get('mayCommit') is not False
                    or media_result.get('mayRelease') is not False):
                _fail()
            self._media_result = media_result
            self._runner_policy_hash = media_result['runnerPolicySha256']
            if self._holder.status().get('generation') != self._generation:
                _fail()
        except BaseException:
            self._failed = True
            if self._holder is not None:
                try: self._holder.close()
                except BaseException: pass
            error = HostQuarantineSessionError('Host quarantine is incomplete and requires independent review.')
            error.phase = phase
            raise error from None

    def status(self):
        if self._closed or self._failed or self._holder is None:
            _fail()
        try:
            current = self._holder.status()
            if current.get('generation') != self._generation:
                _fail()
            import host_media_mount_audit
            mounts = host_media_mount_audit.inspect_reviewed_media_mounts(require_alias_ready=True)
            if (mounts.get('generation') != self._generation or mounts.get('writerPolicySha256') != self._writer_result['policySha256']
                    or mounts.get('runnerPolicySha256') != self._runner_policy_hash or mounts.get('continuousFenceVerified') is not False):
                _fail()
            if mounts['runnerRunning']:
                identity = (mounts['runnerPid'], mounts['runnerStartTicks'])
                if self._runner_finished or self._observed_runner is not None and self._observed_runner != identity:
                    _fail()
                self._observed_runner = identity
            elif self._observed_runner is not None:
                self._runner_finished = True
            return {'format':'reader-host-quarantine-session/1', 'generation':self._generation,
                    'holderIntentSha256':current['intentSha256'],
                    'writerPolicySha256':self._writer_result['policySha256'],
                    'reviewedWriterStepsAcknowledged':True, 'reviewedNetworkStepAcknowledged':True, 'reviewedPostgresStepsAcknowledged':True,
                    'reviewedMediaPathStepAcknowledged':True,
                    'reviewedRunnerRunning':mounts['runnerRunning'], 'mediaMountsSampled':True,
                    'physicalFenceVerified':False, 'mayCommit':False, 'mayRetry':False, 'mayRelease':False}
        except Exception:
            self._failed = True
            raise HostQuarantineSessionError('Host quarantine is incomplete and requires independent review.') from None

    def advance_reviewed_runner_stage(self, gate):
        """Re-arm one fixed container only after its prior process is gone."""
        import host_clone_pg_import as clone
        import host_production_authority as native
        if gate is not native._ACTIVE or gate.session is not self or not getattr(gate,'stage_completed',None): _fail()
        native.assert_native_production_gate(gate)
        if not self._runner_finished or self._observed_runner is None: _fail()
        config,_,_,_=runner._config();runner._container(config)
        pg=clone.require_completed_reader_clone()
        if clone._query(pg['containerId'],"SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE application_name LIKE 'reader-production-%'")!='0': _fail()
        native.assert_native_production_gate(gate);runner._container(config)
        self._observed_runner=None;self._runner_finished=False

    def close(self):
        """End only the lifetime observation; do not restore or release quarantine."""
        if self._closed:
            return
        self._closed = True
        if self._holder is not None:
            self._holder.close()

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        self.close()
