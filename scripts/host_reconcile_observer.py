#!/usr/bin/python3 -I
"""Read a completed apply checkpoint under the same live clone candidate.

Only authenticated durable facts and independently observed absence are
returned. This does not create a reconciliation or authorize a gate.
"""
import hashlib, json, os, re, stat, uuid
import host_cutover_release as state
import host_hba_backup as backup
import host_media_quarantine as paths
import host_production_authority as native
import host_production_diagnostics as diagnostics
import host_production_runner as runner
import host_clone_pg_import as clone
import host_docker_runner_binding as docker
import host_quarantine_approval as approval
import host_writer_quarantine as writer

def _fail(): raise RuntimeError('Reconcile candidate unavailable or changed.')

def observe(gate):
    native.assert_native_production_gate(gate)
    if gate is not native._CANDIDATE: _fail()
    request=json.loads(approval._read_file('reconcile-observation-request.json',0o600,8192).decode('utf8'),object_pairs_hook=writer._unique)
    if (type(request) is not dict or set(request)!={'format','operationId','sourceId'} or request['format']!='reader-reconcile-observation-request/1'
            or type(request['operationId']) is not str or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',request['operationId'])
            or type(request['sourceId']) is not str or not re.fullmatch(r'[a-f0-9]{64}',request['sourceId'])): _fail()
    op=request['operationId'];source=diagnostics.observe_authenticated_private_source(gate,{'sourceId':request['sourceId']},candidate=True)
    config,runner_sha,_,_=runner._config();pg=clone.require_completed_reader_clone()
    record=runner._Intent(str(uuid.uuid4()),config['runnerId'],runner_sha)
    try:
        prior=record.completed.get(op);finished=prior.get('finished') if type(prior) is dict else None
        if type(finished) is not dict or finished.get('runnerSucceeded') is not True: _fail()
        if json.loads(docker._exec(['container','inspect','--format','{{json .State.Running}}',config['runnerId']]).strip()) is not False: _fail()
        volume=json.loads(docker._exec(['volume','inspect','--format','{{json .}}',config['stateVolume']]),object_pairs_hook=writer._unique)
        path='/var/lib/docker/volumes/'+config['stateVolume']+'/_data'
        if type(volume) is not dict or volume.get('Name')!=config['stateVolume'] or volume.get('Driver')!='local' or volume.get('Scope')!='local' or volume.get('Mountpoint')!=path or volume.get('Options') not in (None,{}) or os.path.realpath(path)!=path: _fail()
        directory=paths._open_root_controlled_path(path);master=state._master()
        try:
            st=os.fstat(directory)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid!=100 or st.st_gid!=101 or stat.S_IMODE(st.st_mode)!=0o700 or not backup._known_xattrs(directory): _fail()
            backup._mount(directory,('ext4','xfs'));key=hashlib.sha256(master).digest();names=sorted(n for n in os.listdir(directory) if re.fullmatch(r'lease-[0-9]{10}\.json',n))
            if not names or len(names)>100000 or any(name!='lease-%010d.json'%i for i,name in enumerate(names)): _fail()
            previous=None;last=None
            for index,name in enumerate(names):
                lease,digest=state._record(directory,name,key)
                if (lease.get('format')!='reader-production-release-lease-record/2' or lease.get('sequence')!=index
                        or lease.get('previousLeaseSha256')!=previous or lease.get('sourceFingerprint')!=source['sourceCapabilityFingerprint']): _fail()
                previous=digest;last=lease
            if last.get('operationId')!=op or last.get('operationScope')!='apply' or last.get('runnerContainerId')!=config['runnerId']: _fail()
            files=set(os.listdir(directory));topic='topic-commit-'+op+'.json';regular='pending-'+op+'.json'
            if (topic in files)==(regular in files): _fail()
            pending,checkpoint=state._record(directory,topic if topic in files else regular,key)
            if (pending.get('operationId')!=op or pending.get('leaseSha256')!=previous
                    or pending.get('format')!=('reader-production-topic-commit-pending/1' if topic in files else 'reader-production-release-pending/2')
                    or topic not in files and pending.get('kind')!='apply'): _fail()
            backend=last.get('backend')
            if (type(backend) is not dict or set(backend)!={'pid','backendStartEpochMicros','postmasterStartEpochMicros'}
                    or type(backend['pid']) is not str or not re.fullmatch(r'[1-9][0-9]{0,9}',backend['pid'])
                    or type(backend['backendStartEpochMicros']) is not str or not re.fullmatch(r'[1-9][0-9]{0,18}',backend['backendStartEpochMicros'])
                    or backend['postmasterStartEpochMicros']!=pg['postmasterStartEpochMicros']): _fail()
            sql=("SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE (pid="+backend['pid']+
                 " AND (extract(epoch from backend_start)*1000000)::numeric(30,0)::text='"+backend['backendStartEpochMicros']+
                 "') OR application_name LIKE 'reader-production-%'")
            if clone._query(pg['containerId'],sql)!='0': _fail()
            native.assert_native_production_gate(gate);record.check()
            return {'format':'reader-reconcile-observation/1','checkpointKind':'apply','checkpointOperationId':op,'checkpointSha256':checkpoint,
                    'priorRunnerContainerId':config['runnerId'],'priorRunnerHostPid':finished['runnerHostPid'],'priorRunnerStartTicks':finished['runnerStartTicks'],
                    'priorBackendPid':backend['pid'],'priorBackendStartEpochMicros':backend['backendStartEpochMicros'],
                    'priorPostmasterStartEpochMicros':backend['postmasterStartEpochMicros'],'priorRunnerStopped':True,'priorBackendAbsent':True,
                    'activeReleaseTransactions':0,'topicCheckpoint':topic in files,'authorizationGranted':False}
        finally:
            for i in range(len(master)):master[i]=0
            os.close(directory)
    finally:record.close()
