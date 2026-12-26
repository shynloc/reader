#!/usr/bin/python3 -I
"""Topic signing only from the live reviewed clone gate and authenticated state."""
import base64, hashlib, json, os, re, stat, time
import host_cutover_release as state
import host_hba_backup as backup
import host_media_attestation as attest
import host_media_observer as observer
import host_media_quarantine as paths
import host_production_authority as native
import host_production_diagnostics as diagnostics
import host_production_runner as runner
import host_docker_runner_binding as docker
import host_quarantine_approval as approval
import host_writer_quarantine as writer

def _fail(): raise RuntimeError('Topic review evidence unavailable or changed.')
def _request(name):
    value=json.loads(approval._read_file(name,0o600,16384).decode('utf8'),object_pairs_hook=writer._unique)
    if type(value) is not dict or value.get('format')!='reader-host-topic-sign-request/1' or value.get('action') not in ('observe-proposal','sign-proposal','observe-execution','sign-execution') or type(value.get('sourceOperationId')) is not str or not attest._UUID.fullmatch(value['sourceOperationId']): _fail()
    expected={'format','action','sourceOperationId'} | ({'review','ownerSignature'} if value['action'].startswith('sign-') else set())
    if set(value)!=expected: _fail()
    return value

def _projection(directory,key,profile,source_op):
    receipt,receipt_sha=state._record(directory,'topic-review-'+source_op+'.json',key)
    if (receipt.get('format')!='reader-production-topic-review-receipt/1' or receipt.get('operationId')!=source_op or receipt.get('stateStoreId')!=profile['stateStoreId'] or receipt.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint'] or receipt.get('stableTargetFingerprint')!=profile['stableTargetFingerprint'] or receipt.get('canApply') is not False or receipt.get('bindingSignsProjection') is not False or receipt.get('authorization')!='not-granted'): _fail()
    found=[]
    for name in os.listdir(directory):
        if re.fullmatch(r'lease-[0-9]{10}\.json',name):
            lease,digest=state._record(directory,name,key)
            if lease.get('operationId')==source_op: found.append((lease,digest))
    if len(found)!=1 or found[0][1]!=receipt.get('leaseSha256') or found[0][0].get('operationScope')!='read-only-plan': _fail()
    terminal,_=state._record(directory,'terminal-'+source_op+'.json',key)
    if terminal!={'format':'reader-production-release-terminal/2','operationId':source_op,'leaseSha256':found[0][1],'status':'completed','checkpointSha256':None,'resolvesOperationId':None}: _fail()
    raw=state._topic_chunks(directory,key,source_op,receipt['leaseSha256'],receipt.get('chunkSha256'),'topic-projection','reader-production-topic-projection-chunk/1')
    if hashlib.sha256(raw).hexdigest()!=receipt.get('planBytesSha256'): _fail()
    plan=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    if type(plan) is not dict or plan.get('format')!='reader-private-restore-plan/1' or plan.get('canApply') is not False or plan.get('blockingCodes')!=['topic_change_not_implemented'] or type(plan.get('reader')) is not dict or plan['reader'].get('canApply') is not True: _fail()
    ph=hashlib.sha256(json.dumps({k:v for k,v in plan.items() if k!='planSha256'},separators=(',',':'),ensure_ascii=False).encode('utf8')).hexdigest()
    t=plan.get('topicTransition')
    if ph!=plan.get('planSha256') or ph!=receipt.get('restorePlanSha256') or type(t) is not dict or t.get('format')!='reader-topic-transition/1' or state._fingerprint(t)!=receipt.get('topicTransitionSha256') or t.get('beforePublicSha256')!=plan.get('protectedPublicSha256'): _fail()
    before=t.get('sequenceBefore');after=t.get('sequenceAfter')
    if type(before) is not dict or type(after) is not dict or type(t.get('sequenceChangeNonTransactional')) is not bool or (before!=after)!=t['sequenceChangeNonTransactional']: _fail()
    names=('beforePublicSha256','afterPublicSha256','beforePublicRowsSha256','afterPublicRowsSha256','otherPublicTablesSha256','otherSequencesSha256','sequenceBefore','sequenceAfter','sequenceChangeNonTransactional')
    if any(k not in t for k in names): _fail()
    pending={'format':'reader-production-topic-pending/1','operationId':source_op,'sourceFingerprint':profile['sourceCapabilityFingerprint'],'stableTargetFingerprint':profile['stableTargetFingerprint'],'approvedRestorePlanSha256':ph,'topicTransitionSha256':state._fingerprint(t),**{k:t[k] for k in names},'authorization':'not-granted'}
    return plan,pending,receipt_sha

def _observe(gate,request):
    native.assert_native_production_gate(gate)
    profile,_,_,_=diagnostics._review(gate.policy['profileSha256']); claim=getattr(gate,'media_claim',None); binding=getattr(gate,'media_binding_fingerprint',None)
    if not getattr(gate,'media_claim_signed',False) or type(claim) is not dict or type(binding) is not str or not re.fullmatch(r'[a-f0-9]{64}',binding): _fail()
    action=request['action'];scope='plan' if action.endswith('proposal') else 'apply'
    if claim.get('scope')!=scope or profile.get('operationScope')!=('read-only-plan' if scope=='plan' else 'apply'): _fail()
    now=time.time_ns()//1000000
    if not attest._time(claim['issuedAt'])<=now<attest._time(claim['expiresAt']): _fail()
    config,_,_,_=runner._config();volume=json.loads(docker._exec(['volume','inspect','--format','{{json .}}',config['stateVolume']]),object_pairs_hook=writer._unique)
    path='/var/lib/docker/volumes/'+config['stateVolume']+'/_data'
    if type(volume) is not dict or volume.get('Name')!=config['stateVolume'] or volume.get('Driver')!='local' or volume.get('Scope')!='local' or volume.get('Mountpoint')!=path or volume.get('Options') not in (None,{}) or os.path.realpath(path)!=path: _fail()
    directory=paths._open_root_controlled_path(path);master=state._master()
    try:
        st=os.fstat(directory)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid!=100 or st.st_gid!=101 or stat.S_IMODE(st.st_mode)!=0o700 or str(st.st_dev)!=profile['stateDevice'] or str(st.st_ino)!=profile['stateInode'] or not backup._known_xattrs(directory): _fail()
        backup._mount(directory,('ext4','xfs'));key=hashlib.sha256(master).digest();op=request['sourceOperationId']
        plan,pending,receipt_sha=_projection(directory,key,profile,op)
        result={'format':'reader-host-topic-observation/1','sourceOperationId':op,'receiptSha256':receipt_sha,'pending':pending,'mediaBindingFingerprint':binding}
        if scope=='apply':
            sig,sig_sha=state._record(directory,'topic-signature-'+op+'.json',key)
            proposal,proposal_sha=state._record(directory,'topic-intent-'+op+'.json',key);saved,_=state._record(directory,'topic-pending-'+op+'.json',key)
            owner=approval._read_file('owner-key.der',0o644,44);host=approval._read_file('host-public-key.der',0o644,44);policy,_=writer._policy()
            if hashlib.sha256(owner).hexdigest()!=policy['ownerPublicKeySha256'] or owner==host: _fail()
            fields=['format','mediaBindingFingerprint','topicReviewReceiptSha256','pendingSha256','issuedAt','expiresAt','nonce']
            rev,rev_sha=state._signed_pair(sig.get('review'),b'reader-workbench:production-topic-review:v1\0',fields,owner,host,canonical=True)
            if (sig.get('format')!='reader-production-topic-signed-review/1' or sig.get('operationId')!=op or sig.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint'] or sig.get('stableTargetFingerprint')!=profile['stableTargetFingerprint'] or sig.get('receiptSha256')!=receipt_sha or sig.get('reviewSha256')!=rev_sha or sig.get('authorization')!='not-granted' or rev['format']!='reader-production-topic-review/1' or rev['mediaBindingFingerprint']!=sig.get('bindingFingerprint') or rev['topicReviewReceiptSha256']!=receipt_sha or rev['pendingSha256']!=state._fingerprint(pending) or proposal.get('format')!='reader-production-topic-proposal-intent/1' or proposal.get('operationId')!=op or proposal.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint'] or proposal.get('stableTargetFingerprint')!=profile['stableTargetFingerprint'] or proposal.get('receiptSha256')!=receipt_sha or proposal.get('signatureRecordSha256')!=sig_sha or proposal.get('pending')!=pending or proposal.get('authorization')!='not-granted' or proposal.get('execution')!='not-started' or saved.get('format')!='reader-production-topic-proposal-pending/1' or saved.get('operationId')!=op or saved.get('intentSha256')!=proposal_sha or saved.get('pendingSha256')!=state._fingerprint(pending) or saved.get('commitStatus')!='not-started' or saved.get('authorization')!='not-granted'): _fail()
            state._nonce(directory,profile,'review',op,rev,{'receiptSha256':receipt_sha,'reviewSha256':rev_sha},sig.get('replayKey'))
            if op==claim['operationId'] or plan.get('planSha256')!=claim.get('restorePlanSha256') or plan.get('targetSchemaSha256')!=profile['pgSchemaSha256'] or plan.get('targetDataSha256')!=claim['databaseBeforeSha256'] or plan.get('predictedRestoredDataSha256')!=claim['databaseAfterSha256'] or plan.get('transformations',{}).get('readerTimestamps')!='approved-fixed-time' or plan['transformations'].get('readerFixedAt')!=claim['migrationTimestamp']: _fail()
            intent={'format':'reader-production-topic-execution-intent/1','sourceOperationId':op,'executionOperationId':claim['operationId'],'sourceFingerprint':profile['sourceCapabilityFingerprint'],'stableTargetFingerprint':profile['stableTargetFingerprint'],'topicReviewReceiptSha256':receipt_sha,'topicSignedReviewSha256':sig_sha,'mediaPlanSha256':claim['planSha256'],'targetSchemaSha256':plan['targetSchemaSha256'],'databaseBeforeSha256':plan['targetDataSha256'],'databaseAfterSha256':plan['predictedRestoredDataSha256'],'mediaBeforeSha256':claim['mediaBeforeSha256'],'mediaAfterSha256':claim['mediaAfterSha256'],'migrationTimestamp':plan['transformations']['readerFixedAt'],'topic':pending,'sequencePhase':'after-confirmed-commit-only','authorization':'not-granted','execution':'not-started'}
            result['intent']=intent;result['intentSha256']=state._fingerprint(intent)
        observer.require_reviewed_media_facts(profile);native.assert_native_production_gate(gate)
        return result
    finally:
        os.close(directory)
        for i in range(len(master)): master[i]=0

def observe(gate):
    request=_request('topic-observe-request.json')
    if not request['action'].startswith('observe-'): _fail()
    result=_observe(gate,request);gate.topic_observation=result;gate.topic_observation_action=request['action'];return result

def sign(gate):
    request=_request('topic-sign-request.json');action=request['action']
    if not action.startswith('sign-') or getattr(gate,'topic_signed',False): _fail()
    if getattr(gate,'topic_observation_action',None)!=action.replace('sign-','observe-'): _fail()
    observed=_observe(gate,request)
    if observed!=getattr(gate,'topic_observation',None): _fail()
    review=request['review'];is_proposal=action=='sign-proposal'
    fields=['format','mediaBindingFingerprint','topicReviewReceiptSha256','pendingSha256','issuedAt','expiresAt','nonce'] if is_proposal else ['format','intentSha256','issuedAt','expiresAt','nonce']
    if type(review) is not dict or set(review)!=set(fields): _fail()
    if (review['format']!=('reader-production-topic-review/1' if is_proposal else 'reader-production-topic-execution-review/1') or type(review.get('nonce')) is not str or not re.fullmatch(r'[a-f0-9]{64}',review['nonce'])): _fail()
    if is_proposal:
        if review['mediaBindingFingerprint']!=observed['mediaBindingFingerprint'] or review['topicReviewReceiptSha256']!=observed['receiptSha256'] or review['pendingSha256']!=state._fingerprint(observed['pending']): _fail()
        payload=b'reader-workbench:production-topic-review:v1\0'+attest._canonical(review)
    else:
        if review['intentSha256']!=observed['intentSha256']: _fail()
        payload=b'reader-workbench:production-topic-execution-review:v1\0'+json.dumps({k:review[k] for k in fields},separators=(',',':'),ensure_ascii=True).encode('ascii')
    issued=attest._time(review['issuedAt']);expires=attest._time(review['expiresAt']);claim=gate.media_claim;now=time.time_ns()//1000000
    if not attest._time(claim['issuedAt'])<=issued<=now<expires<=attest._time(claim['expiresAt']) or expires-issued>900000: _fail()
    owner=approval._read_file('owner-key.der',0o644,44);host=approval._read_file('host-public-key.der',0o644,44);policy,_=writer._policy()
    if hashlib.sha256(owner).hexdigest()!=policy['ownerPublicKeySha256'] or owner==host: _fail()
    approval._signature(payload,attest._signature(request['ownerSignature']),owner)
    native.assert_native_production_gate(gate);private=bytearray(approval._read_file('host-signing-key.der',0o600,48))
    try:
        if len(private)!=48 or not bytes(private).startswith(attest._PKCS8_PREFIX) or attest._crypto('public',private)!=host: _fail()
        signature=attest._crypto('sign',private,payload);native.assert_native_production_gate(gate)
        if _observe(gate,request)!=observed or not issued<=time.time_ns()//1000000<expires: _fail()
        gate.topic_signed=True
        return {'format':'reader-host-topic-signature/1','hostSignature':base64.urlsafe_b64encode(signature).decode('ascii').rstrip('=')}
    finally:
        for i in range(len(private)): private[i]=0
