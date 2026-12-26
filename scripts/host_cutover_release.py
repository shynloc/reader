#!/usr/bin/python3 -I
"""Independent v4 cutover observations; no release from unverified receipts.

This module only reads native facts and authenticated durable records. It does
not change a fence or assert that old Reader schedulers have been stopped.
"""
import hashlib
import hmac
import json
import os
import re
import stat
import base64
import ctypes
import fcntl
import time

import host_hba_backup as backup
import host_media_attestation as attest
import host_quarantine_approval as approval
import host_media_observer as observer
import host_media_quarantine as paths
import host_production_authority as native
import host_production_diagnostics as diagnostics
import host_production_runner as runner
import host_docker_runner_binding as docker
import host_writer_quarantine as writer

class CutoverReleaseError(RuntimeError): pass
def _fail(): raise CutoverReleaseError('Cutover evidence unavailable or changed.')

def _canonical(value):
    def check(v):
        if type(v) is dict:
            if any(type(k) is not str or not k.isascii() for k in v): _fail()
            for item in v.values(): check(item)
        elif type(v) is list:
            for item in v: check(item)
        elif type(v) is str:
            if not v.isascii(): _fail()
        elif type(v) is int:
            if abs(v)>9007199254740991: _fail()
        elif v is not None and type(v) is not bool: _fail()
    check(value)
    return json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')

def _master():
    directory=paths._open_root_controlled_path(runner._SECRET_HOST)
    try:
        parent=os.fstat(directory)
        if parent.st_uid!=0 or parent.st_gid!=101 or stat.S_IMODE(parent.st_mode)!=0o750: _fail()
        fd=os.open('master',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
        try:
            st=os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_uid!=100 or stat.S_IMODE(st.st_mode)!=0o600 or st.st_nlink!=1 or not 0<st.st_size<=30002: _fail()
            data=bytearray(backup._read(fd,st))
            if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat('master',dir_fd=directory,follow_symlinks=False))!=backup._content_id(st): _fail()
            if data.endswith(b'\n'):data.pop()
            if data.endswith(b'\r'):data.pop()
            if not 32<=len(data)<=30000 or any(c in data for c in (0,10,13)): _fail()
            data.decode('utf8');return data
        finally:os.close(fd)
    finally:os.close(directory)

def _record(directory,name,key):
    if not re.fullmatch(r'(?:terminal-[a-f0-9-]{36}|pending-[a-f0-9-]{36}|media-intent-[a-f0-9-]{36}|media-reconcile-[a-f0-9-]{36}|media-manifest-[a-f0-9-]{36}-(?:before|after)-[0-9]{6}|lease-[0-9]{10}|topic-(?:reconcile|commit|media-intent|media-joint|execution|precommit|authorization|attempt|review|signature|intent|pending|sequence-intent|sequence-done)-[a-f0-9-]{36}|topic-(?:projection|media-plan)-[a-f0-9-]{36}-[0-9]{6})\.json',name): _fail()
    fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
    try:
        st=os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid!=100 or st.st_gid!=101 or stat.S_IMODE(st.st_mode)!=0o600
                or st.st_nlink!=1 or not 0<st.st_size<=131072 or not backup._known_xattrs(fd)): _fail()
        raw=backup._read(fd,st)
        if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat(name,dir_fd=directory,follow_symlinks=False))!=backup._content_id(st): _fail()
        data=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
        if type(data) is not dict or set(data)!={'record','mac'} or type(data['record']) is not dict or type(data['mac']) is not str or not re.fullmatch(r'[a-f0-9]{64}',data['mac']): _fail()
        digest=hmac.new(key,b'reader-production-release-state-record:v2\0'+hashlib.sha256(_canonical(data['record'])).hexdigest().encode('ascii'),hashlib.sha256).hexdigest()
        if not hmac.compare_digest(digest,data['mac']): _fail()
        return data['record'],hashlib.sha256(raw).hexdigest()
    finally:os.close(fd)


def _fingerprint(value):
    # Mirrors privateReleaseFingerprint for the JSON-shaped, string/boolean/
    # integer records in this protocol; source content may contain Unicode.
    def valid(v):
        if type(v) is dict:
            if any(type(k) is not str or not k.isascii() for k in v): _fail()
            for item in v.values(): valid(item)
        elif type(v) is list:
            for item in v: valid(item)
        elif type(v) is int:
            if abs(v)>9007199254740991: _fail()
        elif type(v) is not str and type(v) is not bool and v is not None: _fail()
    valid(value)
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode('utf8')).hexdigest()


def _signed_pair(review,domain,fields,owner,host,canonical=False):
    if type(review) is not dict or set(review)!=set(fields)|{'ownerSignature','hostSignature'}: _fail()
    body={name:review[name] for name in fields}
    raw=(_canonical(body) if canonical else json.dumps(body,separators=(',',':'),ensure_ascii=True).encode('ascii'))
    data=domain+raw
    for name,key in (('ownerSignature',owner),('hostSignature',host)):
        signature=attest._signature(review[name]);approval._signature(data,signature,key)
    return body,hashlib.sha256(data).hexdigest()


def _topic_chunks(directory,key,op,lease,hashes,prefix,chunk_format):
    if type(hashes) is not list or not 0<len(hashes)<=1000: _fail()
    parts=[]
    for index,expected in enumerate(hashes):
        if type(expected) is not str or not re.fullmatch(r'[a-f0-9]{64}',expected): _fail()
        chunk,digest=_record(directory,prefix+'-'+op+'-%06d.json'%index,key)
        if (digest!=expected or set(chunk)!={'format','operationId','leaseSha256','index','data'}
                or chunk['format']!=chunk_format or chunk['operationId']!=op or chunk['leaseSha256']!=lease
                or chunk['index']!=index or type(chunk['data']) is not str): _fail()
        try: raw=base64.b64decode(chunk['data'],validate=True)
        except (ValueError,TypeError): _fail()
        if not 0<len(raw)<=40000 or base64.b64encode(raw).decode('ascii')!=chunk['data']: _fail()
        parts.append(raw)
    result=b''.join(parts)
    if len(result)>40000000: _fail()
    return result


def _nonce(directory,profile,kind,op,review,claim,recorded_replay):
    nonce=review.get('nonce');domain='reader-production-topic-'+kind+'-replay/1'
    if type(nonce) is not str or not re.fullmatch(r'[a-f0-9]{64}',nonce): _fail()
    replay=hashlib.sha256((domain+'\0'+_fingerprint({'stateStoreId':profile['stateStoreId'],'stableTargetFingerprint':profile['stableTargetFingerprint'],'operationId':op,'nonce':nonce})).encode('ascii')).hexdigest()
    if replay!=recorded_replay: _fail()
    name='nonce-'+replay+'.json';fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
    try:
        st=os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid!=100 or st.st_gid!=101 or stat.S_IMODE(st.st_mode)!=0o600
                or st.st_nlink!=1 or not 0<st.st_size<=8192 or not backup._known_xattrs(fd)): _fail()
        raw=backup._read(fd,st)
        if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat(name,dir_fd=directory,follow_symlinks=False))!=backup._content_id(st): _fail()
        data=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    finally: os.close(fd)
    expected={'format':domain,'operationId':op,**claim,'nonce':nonce}
    if (type(data) is not dict or set(data)!={'format','observedAtEpochMs','claim'} or data['format']!='reader-production-durable-nonce/2'
            or data['claim']!=expected or type(data['observedAtEpochMs']) is not int): _fail()
    start=attest._time(review['issuedAt']);end=attest._time(review['expiresAt'])
    if not 0<end-start<=900000 or not start<=data['observedAtEpochMs']<end: _fail()


def _topic_evidence(directory,key,profile,receipt,pending,pending_sha,placement,placement_sha,original):
    """Authenticate joint topic/media history; a matching live target remains mandatory."""
    op=profile['checkpointOperationId'];lease=receipt['originalLeaseSha256'];source=profile['sourceCapabilityFingerprint'];target=profile['stableTargetFingerprint']
    if (pending.get('format')!='reader-production-topic-commit-pending/1' or pending.get('operationId')!=op
            or pending.get('leaseSha256')!=lease or pending.get('sourceFingerprint')!=source or pending.get('stableTargetFingerprint')!=target
            or pending.get('mediaIntentSha256')!=placement_sha or pending.get('commitStatus')!='unknown-after-persist'
            or pending.get('authorization')!='not-granted' or type(pending.get('transactionId')) is not str
            or not re.fullmatch(r'[1-9]\d{0,19}',pending['transactionId'])): _fail()
    if (placement.get('format')!='reader-production-topic-media-placement-intent/1' or placement.get('operationId')!=op
            or placement.get('stateStoreId')!=profile['stateStoreId'] or placement.get('leaseSha256')!=lease
            or placement.get('sourceFingerprint')!=source or placement.get('stableTargetFingerprint')!=target
            or placement.get('authorization')!='not-granted' or placement.get('transaction')!='not-started'
            or placement.get('mediaObservationAtCreation')!='before-placement'): _fail()
    joint,joint_sha=_record(directory,'topic-media-joint-'+op+'.json',key)
    if (placement.get('jointSha256')!=joint_sha or joint.get('format')!='reader-production-topic-media-joint/1'
            or joint.get('operationId')!=op or joint.get('stateStoreId')!=profile['stateStoreId'] or joint.get('leaseSha256')!=lease
            or joint.get('sourceFingerprint')!=source or joint.get('stableTargetFingerprint')!=target
            or joint.get('mediaBindingFingerprint')!=placement.get('mediaBindingFingerprint')
            or joint.get('mediaPlanSha256')!=placement.get('mediaPlanSha256') or joint.get('pending')!=placement.get('pending')
            or joint.get('authorization')!='not-granted' or joint.get('transaction')!='not-started' or joint.get('media')!='not-installed'): _fail()
    plan_bytes=_topic_chunks(directory,key,op,lease,joint.get('planChunkSha256'),'topic-media-plan','reader-production-topic-media-plan-chunk/1')
    if hashlib.sha256(plan_bytes).hexdigest()!=joint.get('planBytesSha256'): _fail()
    plan=json.loads(plan_bytes.decode('utf8'),object_pairs_hook=writer._unique)
    if (type(plan) is not dict or plan.get('format')!='reader-private-media-install-plan/1' or plan.get('authorization')!='not-granted'
            or plan.get('transaction')!='not-started' or plan.get('planSha256')!=joint.get('mediaPlanSha256')
            or plan.get('targetIdentitySha256')!=target or _fingerprint({k:v for k,v in plan.items() if k not in ('planSha256','authorization','transaction')})!=plan['planSha256']): _fail()
    for side in ('beforeMedia','afterMedia'):
        inv=plan.get(side)
        if type(inv) is not dict or set(inv)!={'files','sha256'} or type(inv['files']) is not list or len(inv['files'])>100000: _fail()
        files=inv['files']
        if (any(type(x) is not dict or set(x)!={'storageKey','size','sha256'} or type(x['storageKey']) is not str
                or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)',x['storageKey'])
                or type(x['size']) is not int or not 0<=x['size']<=9007199254740991 or type(x['sha256']) is not str
                or not re.fullmatch(r'[a-f0-9]{64}',x['sha256']) for x in files)
                or [x['storageKey'] for x in files]!=sorted({x['storageKey'] for x in files})
                or _fingerprint({'format':'reader-media-inventory/1','files':files})!=inv['sha256']): _fail()
    before,after=plan['beforeMedia'],plan['afterMedia'];mp=placement.get('pending')
    if (type(mp) is not dict or mp.get('format')!='reader-private-media-pending/1' or mp.get('planSha256')!=plan['planSha256']
            or mp.get('sourcePacketId')!=plan.get('packetId') or mp.get('targetIdentitySha256')!=target
            or mp.get('beforeMediaSha256')!=before['sha256'] or mp.get('afterMediaSha256')!=after['sha256']
            or mp.get('afterMediaSha256')!=receipt['mediaSha256'] or mp.get('afterDatabaseSha256')!=receipt['databaseSha256']): _fail()
    execution,execution_sha=_record(directory,'topic-execution-'+op+'.json',key)
    precommit,precommit_sha=_record(directory,'topic-precommit-'+op+'.json',key)
    if (execution_sha!=pending.get('executionSha256') or precommit_sha!=pending.get('precommitSha256')
            or joint.get('executionSha256')!=execution_sha or joint.get('precommitSha256')!=precommit_sha
            or execution.get('format')!='reader-production-topic-execution-record/1' or execution.get('operationId')!=op
            or execution.get('leaseSha256')!=lease or execution.get('authorization')!='not-granted' or execution.get('execution')!='not-started'
            or precommit.get('format')!='reader-production-topic-precommit-record/1' or precommit.get('operationId')!=op
            or precommit.get('leaseSha256')!=lease or precommit.get('executionSha256')!=execution_sha
            or precommit.get('transaction')!='not-started' or precommit.get('authorization')!='not-granted' or precommit.get('draft')!=pending.get('draft')): _fail()
    intent=execution.get('intent');topic=intent.get('topic') if type(intent) is dict else None;draft=precommit.get('draft')
    if (type(intent) is not dict or intent.get('format')!='reader-production-topic-execution-intent/1'
            or intent.get('executionOperationId')!=op or intent.get('sourceOperationId')!=joint.get('sourceOperationId')
            or intent.get('sourceFingerprint')!=source or intent.get('stableTargetFingerprint')!=target or intent.get('mediaPlanSha256')!=plan['planSha256']
            or intent.get('targetSchemaSha256')!=receipt['schemaSha256'] or intent.get('databaseAfterSha256')!=receipt['databaseSha256']
            or intent.get('mediaAfterSha256')!=receipt['mediaSha256'] or intent.get('mediaBeforeSha256')!=before['sha256']
            or intent.get('databaseBeforeSha256')!=mp.get('beforeDatabaseSha256') or intent.get('sequencePhase')!='after-confirmed-commit-only'
            or intent.get('authorization')!='not-granted' or intent.get('execution')!='not-started' or type(topic) is not dict
            or topic.get('format')!='reader-production-topic-pending/1' or topic.get('sourceFingerprint')!=source
            or topic.get('stableTargetFingerprint')!=target or topic.get('afterPublicSha256')!=receipt['protectedPublicSha256']
            or topic.get('authorization')!='not-granted' or type(draft) is not dict
            or draft.get('executionIntentSha256')!=_fingerprint(intent) or draft.get('databaseAfterSha256')!=receipt['databaseSha256']
            or draft.get('publicAfterSha256')!=receipt['protectedPublicSha256'] or draft.get('mediaAfterSha256')!=receipt['mediaSha256']
            or draft.get('sequenceBefore')!=topic.get('sequenceBefore') or draft.get('sequenceAfter')!=topic.get('sequenceAfter')
            or draft.get('authorization')!='not-granted' or draft.get('commitStatus')!='not-attempted'): _fail()
    owner=approval._read_file('owner-key.der',0o644,44);host=approval._read_file('host-public-key.der',0o644,44)
    policy,_=writer._policy()
    if (len(owner)!=44 or len(host)!=44 or hashlib.sha256(owner).hexdigest()!=policy['ownerPublicKeySha256'] or owner==host): _fail()
    source_op=joint.get('sourceOperationId')
    if type(source_op) is not str or not attest._UUID.fullmatch(source_op) or source_op==op or execution.get('sourceOperationId')!=source_op: _fail()
    proposal_receipt,proposal_sha=_record(directory,'topic-review-'+source_op+'.json',key)
    signature,signature_sha=_record(directory,'topic-signature-'+source_op+'.json',key)
    proposal,proposal_intent_sha=_record(directory,'topic-intent-'+source_op+'.json',key)
    proposal_pending,_=_record(directory,'topic-pending-'+source_op+'.json',key)
    if (proposal_receipt.get('format')!='reader-production-topic-review-receipt/1' or proposal_receipt.get('operationId')!=source_op
            or proposal_receipt.get('stateStoreId')!=profile['stateStoreId'] or proposal_receipt.get('sourceFingerprint')!=source
            or proposal_receipt.get('stableTargetFingerprint')!=target or proposal_receipt.get('canApply') is not False
            or proposal_receipt.get('bindingSignsProjection') is not False or proposal_receipt.get('authorization')!='not-granted'
            or proposal_sha!=joint.get('topicReviewReceiptSha256') or proposal_sha!=intent.get('topicReviewReceiptSha256')
            or signature_sha!=joint.get('topicSignedReviewSha256') or signature_sha!=intent.get('topicSignedReviewSha256')): _fail()
    planning=[]
    for name in os.listdir(directory):
        if re.fullmatch(r'lease-[0-9]{10}\.json',name):
            candidate,digest=_record(directory,name,key)
            if candidate.get('operationId')==source_op: planning.append((candidate,digest))
    if len(planning)!=1 or planning[0][1]!=proposal_receipt.get('leaseSha256') or planning[0][0].get('operationScope')!='read-only-plan': _fail()
    plan_terminal,_=_record(directory,'terminal-'+source_op+'.json',key)
    if plan_terminal!={'format':'reader-production-release-terminal/2','operationId':source_op,'leaseSha256':planning[0][1],'status':'completed','checkpointSha256':None,'resolvesOperationId':None}: _fail()
    projection=_topic_chunks(directory,key,source_op,proposal_receipt.get('leaseSha256'),proposal_receipt.get('chunkSha256'),'topic-projection','reader-production-topic-projection-chunk/1')
    if hashlib.sha256(projection).hexdigest()!=proposal_receipt.get('planBytesSha256'): _fail()
    restored=json.loads(projection.decode('utf8'),object_pairs_hook=writer._unique)
    if type(restored) is not dict or restored.get('format')!='reader-private-restore-plan/1' or restored.get('canApply') is not False: _fail()
    restore_sha=hashlib.sha256(json.dumps({k:v for k,v in restored.items() if k!='planSha256'},separators=(',',':'),ensure_ascii=False).encode('utf8')).hexdigest()
    transition=restored.get('topicTransition')
    if (restore_sha!=restored.get('planSha256') or restore_sha!=proposal_receipt.get('restorePlanSha256')
            or restore_sha!=topic.get('approvedRestorePlanSha256') or type(transition) is not dict
            or _fingerprint(transition)!=proposal_receipt.get('topicTransitionSha256') or topic.get('topicTransitionSha256')!=_fingerprint(transition)
            or topic.get('operationId')!=source_op or any(topic.get(k)!=transition.get(k) for k in ('beforePublicSha256','afterPublicSha256','beforePublicRowsSha256','afterPublicRowsSha256','otherPublicTablesSha256','otherSequencesSha256','sequenceBefore','sequenceAfter','sequenceChangeNonTransactional'))
            or restored.get('targetSchemaSha256')!=intent.get('targetSchemaSha256') or restored.get('targetDataSha256')!=intent.get('databaseBeforeSha256')
            or restored.get('predictedRestoredDataSha256')!=intent.get('databaseAfterSha256')
            or type(restored.get('transformations')) is not dict or restored['transformations'].get('readerFixedAt')!=intent.get('migrationTimestamp')): _fail()
    expected_draft={'format':'reader-production-topic-commit-pending/1','executionIntentSha256':_fingerprint(intent),
        'databaseBeforeSha256':intent['databaseBeforeSha256'],'databaseAfterSha256':intent['databaseAfterSha256'],
        'publicBeforeSha256':topic['beforePublicSha256'],'publicAfterSha256':topic['afterPublicSha256'],
        'mediaBeforeSha256':intent['mediaBeforeSha256'],'mediaAfterSha256':intent['mediaAfterSha256'],
        'sequenceBefore':topic['sequenceBefore'],'sequenceAfter':topic['sequenceAfter'],
        'sequencePhase':'after-confirmed-commit-only','authorization':'not-granted','commitStatus':'not-attempted'}
    if draft!=expected_draft: _fail()
    review_fields=['format','mediaBindingFingerprint','topicReviewReceiptSha256','pendingSha256','issuedAt','expiresAt','nonce']
    signed_review,signed_sha=_signed_pair(signature.get('review'),b'reader-workbench:production-topic-review:v1\0',review_fields,owner,host,canonical=True)
    if (signature.get('format')!='reader-production-topic-signed-review/1' or signature.get('operationId')!=source_op
            or signature.get('sourceFingerprint')!=source or signature.get('stableTargetFingerprint')!=target or signature.get('receiptSha256')!=proposal_sha
            or signature.get('authorization')!='not-granted' or signature.get('reviewSha256')!=signed_sha
            or signed_review['format']!='reader-production-topic-review/1' or signed_review['mediaBindingFingerprint']!=signature.get('bindingFingerprint')
            or signed_review['topicReviewReceiptSha256']!=proposal_sha or signed_review['pendingSha256']!=_fingerprint(topic)
            or proposal.get('format')!='reader-production-topic-proposal-intent/1' or proposal.get('operationId')!=source_op
            or proposal.get('sourceFingerprint')!=source or proposal.get('stableTargetFingerprint')!=target or proposal.get('receiptSha256')!=proposal_sha
            or proposal.get('signatureRecordSha256')!=signature_sha or proposal.get('pending')!=topic or proposal.get('authorization')!='not-granted'
            or proposal.get('execution')!='not-started' or proposal_pending.get('format')!='reader-production-topic-proposal-pending/1'
            or proposal_pending.get('operationId')!=source_op or proposal_pending.get('intentSha256')!=proposal_intent_sha
            or proposal_pending.get('pendingSha256')!=_fingerprint(topic) or proposal_pending.get('commitStatus')!='not-started'
            or proposal_pending.get('authorization')!='not-granted'): _fail()
    _nonce(directory,profile,'review',source_op,signed_review,{'receiptSha256':proposal_sha,'reviewSha256':signed_sha},signature.get('replayKey'))
    fields=['format','intentSha256','issuedAt','expiresAt','nonce'];review,review_sha=_signed_pair(execution.get('review'),b'reader-workbench:production-topic-execution-review:v1\0',fields,owner,host)
    if (review['format']!='reader-production-topic-execution-review/1' or review['intentSha256']!=_fingerprint(intent)
            or review_sha!=execution.get('reviewSha256') or not re.fullmatch(r'[a-f0-9]{64}',str(review['nonce']))): _fail()
    _nonce(directory,profile,'execution',op,review,{'sourceOperationId':source_op,'intentSha256':_fingerprint(intent),'reviewSha256':review_sha},execution.get('replayKey'))
    authorization,auth_sha=_record(directory,'topic-authorization-'+op+'.json',key);attempt,attempt_sha=_record(directory,'topic-attempt-'+op+'.json',key)
    fields=['format','operationId','bindingFingerprint','leaseSha256','executionSha256','placementIntentSha256','issuedAt','expiresAt','nonce']
    write_review,write_sha=_signed_pair(authorization.get('review'),b'reader-workbench:production-topic-write-review:v1\0',fields,owner,host)
    if (authorization.get('format')!='reader-production-topic-write-authorization/1' or authorization.get('operationId')!=op
            or authorization.get('leaseSha256')!=lease or authorization.get('sourceFingerprint')!=source or authorization.get('stableTargetFingerprint')!=target
            or authorization.get('bindingFingerprint')!=joint.get('mediaBindingFingerprint') or authorization.get('executionSha256')!=execution_sha
            or authorization.get('placementIntentSha256')!=placement_sha or authorization.get('reviewSha256')!=write_sha
            or write_review['format']!='reader-production-topic-write-review/1' or write_review['operationId']!=op
            or write_review['bindingFingerprint']!=authorization['bindingFingerprint'] or write_review['leaseSha256']!=lease
            or write_review['executionSha256']!=execution_sha or write_review['placementIntentSha256']!=placement_sha
            or attempt.get('format')!='reader-production-topic-write-attempt/1' or attempt.get('operationId')!=op
            or attempt.get('leaseSha256')!=lease or attempt.get('authorizationSha256')!=auth_sha or attempt.get('executionSha256')!=execution_sha
            or attempt.get('placementIntentSha256')!=placement_sha or attempt.get('sourceFingerprint')!=source
            or attempt.get('stableTargetFingerprint')!=target or attempt.get('phase')!='claimed-before-media' or attempt.get('automaticRetry') is not False): _fail()
    _nonce(directory,profile,'write',op,write_review,{'leaseSha256':lease,'executionSha256':execution_sha,'placementIntentSha256':placement_sha,'reviewSha256':write_sha},authorization.get('replayKey'))
    changed=topic.get('sequenceChangeNonTransactional');before_seq=topic.get('sequenceBefore');after_seq=topic.get('sequenceAfter')
    if type(changed) is not bool or type(before_seq) is not dict or type(after_seq) is not dict: _fail()
    sequence_names=('topic-sequence-intent-'+op+'.json','topic-sequence-done-'+op+'.json');names=os.listdir(directory)
    if not changed:
        if before_seq!=after_seq or receipt['sequenceEvidenceSha256'] is not None or any(n in names for n in sequence_names): _fail()
    else:
        seq,seq_sha=_record(directory,sequence_names[0],key);done,done_sha=_record(directory,sequence_names[1],key)
        if (receipt['sequenceEvidenceSha256']!=done_sha or seq.get('format')!='reader-production-topic-sequence-intent/1'
                or seq.get('operationId')!=op or seq.get('leaseSha256')!=lease or seq.get('authorizationSha256')!=auth_sha
                or seq.get('attemptSha256')!=attempt_sha or seq.get('pendingSha256')!=pending_sha or seq.get('sourceFingerprint')!=source
                or seq.get('stableTargetFingerprint')!=target or seq.get('before')!=before_seq or seq.get('after')!=after_seq
                or seq.get('databaseAfterSha256')!=receipt['databaseSha256'] or seq.get('mediaAfterSha256')!=receipt['mediaSha256']
                or seq.get('automaticRetry') is not False or done.get('format')!='reader-production-topic-sequence-done/1'
                or done.get('operationId')!=op or done.get('leaseSha256')!=lease or done.get('intentSha256')!=seq_sha
                or done.get('pendingSha256')!=pending_sha or done.get('after')!=after_seq or done.get('automaticRetry') is not False
                or after_seq.get('isCalled') is not True or type(after_seq.get('lastValue')) is not str
                or type(before_seq.get('lastValue')) is not str or not after_seq['lastValue'].isdigit() or not before_seq['lastValue'].isdigit()
                or int(after_seq['lastValue'])<=int(before_seq['lastValue'])): _fail()

def observe_reviewed_release_terminal(gate):
    """Authenticate terminal dependencies and independently resample targets."""
    native.assert_native_production_gate(gate)
    profile,_,_,_=diagnostics._review(gate.policy['profileSha256'])
    if (profile.get('format')!='reader-production-host-profile/4' or profile.get('operationScope')!='reconcile'
            or profile.get('checkpointKind')!='apply' or getattr(gate,'stage_completed',None)!=profile.get('operationId')): _fail()
    config,config_sha,_,_=runner._config();runner._container(config)
    prior=runner._Intent('00000000-0000-4000-8000-'+os.urandom(6).hex(),config['runnerId'],config_sha)
    try:
        if profile['operationId'] not in prior.completed or profile['checkpointOperationId'] not in prior.completed: _fail()
    finally:prior.close()
    volume=json.loads(docker._exec(['volume','inspect','--format','{{json .}}',config['stateVolume']]),object_pairs_hook=writer._unique)
    path='/var/lib/docker/volumes/'+config['stateVolume']+'/_data'
    if type(volume) is not dict or volume.get('Name')!=config['stateVolume'] or volume.get('Driver')!='local' or volume.get('Scope')!='local' or volume.get('Mountpoint')!=path or volume.get('Options') not in (None,{}) or os.path.realpath(path)!=path: _fail()
    directory=paths._open_root_controlled_path(path);master=_master()
    try:
        st=os.fstat(directory)
        if (not stat.S_ISDIR(st.st_mode) or st.st_uid!=100 or st.st_gid!=101 or stat.S_IMODE(st.st_mode)!=0o700
                or str(st.st_dev)!=profile['stateDevice'] or str(st.st_ino)!=profile['stateInode'] or not backup._known_xattrs(directory)): _fail()
        backup._mount(directory,('ext4','xfs'));key=hashlib.sha256(master).digest()
        op=profile['operationId'];origin=profile['checkpointOperationId']
        names=set(os.listdir(directory));topic_name='topic-reconcile-'+op+'.json';media_name='media-reconcile-'+op+'.json'
        if (topic_name in names)==(media_name in names): _fail()
        topic_case=topic_name in names
        receipt,receipt_sha=_record(directory,topic_name if topic_case else media_name,key)
        terminal,terminal_sha=_record(directory,'terminal-'+op+'.json',key)
        pending,pending_sha=_record(directory,('topic-commit-' if topic_case else 'pending-')+origin+'.json',key)
        intent,intent_sha=_record(directory,('topic-media-intent-' if topic_case else 'media-intent-')+origin+'.json',key)
        fields={'format','operationId','sourceOperationId','leaseSha256','originalLeaseSha256','pendingSha256','mediaIntentSha256','sourceFingerprint','stableTargetFingerprint','hostBindingFingerprint','databaseSha256','schemaSha256','protectedPublicSha256','sequenceStateSha256','mediaSha256'}
        if topic_case: fields.add('sequenceEvidenceSha256')
        if (set(receipt)!=fields or receipt['format']!=('reader-production-topic-reconciliation/4' if topic_case else 'reader-production-media-reconciliation/4') or receipt['operationId']!=op or receipt['sourceOperationId']!=origin
                or receipt['pendingSha256']!=pending_sha or receipt['mediaIntentSha256']!=intent_sha or receipt['sourceFingerprint']!=profile['sourceCapabilityFingerprint']
                or receipt['stableTargetFingerprint']!=profile['stableTargetFingerprint'] or profile['checkpointSha256']!=pending_sha): _fail()
        proof=getattr(gate,'current_proof',None)
        if (type(proof) is not dict or proof.get('profileSha256')!=gate.policy['profileSha256']
                or not attest._time(proof['issuedAt'])<=time.time_ns()//1000000<attest._time(proof['expiresAt'])): _fail()
        host_sha=hashlib.sha256(approval._read_file('host-public-key.der',0o644,44)).hexdigest()
        authority=hashlib.sha256(attest._canonical({'format':'reader-reviewed-host-authority/2','profileSha256':gate.policy['profileSha256'],'publicKeySha256':host_sha})).hexdigest()
        unsigned={k:v for k,v in proof.items() if k!='signature'}
        proof_sha=hashlib.sha256(attest._HOST_DOMAIN_V4+attest._canonical(unsigned)).hexdigest()
        binding=hashlib.sha256(attest._canonical({'authoritySha256':authority,'attestationSha256':proof_sha,'nonce':proof['nonce']})).hexdigest()
        if receipt['hostBindingFingerprint']!=binding: _fail()
        if (terminal.get('format')!='reader-production-release-terminal/2' or terminal.get('operationId')!=op or terminal.get('leaseSha256')!=receipt['leaseSha256']
                or terminal.get('status')!='applied-verified' or terminal.get('checkpointSha256')!=pending_sha or terminal.get('resolvesOperationId')!=origin): _fail()
        names=sorted(n for n in os.listdir(directory) if re.fullmatch(r'lease-[0-9]{10}\.json',n))
        if len(names)>100000 or any(n!='lease-%010d.json'%i for i,n in enumerate(names)): _fail()
        records={};previous=None;seen=set()
        for index,name in enumerate(names):
            value,digest=_record(directory,name,key)
            if (value.get('format')!='reader-production-release-lease-record/2' or value.get('sequence')!=index
                    or value.get('previousLeaseSha256')!=previous or value.get('stateStoreId')!=profile['stateStoreId']
                    or value.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint'] or value.get('stableTargetFingerprint')!=profile['stableTargetFingerprint']
                    or type(value.get('operationId')) is not str or not attest._UUID.fullmatch(value['operationId']) or value['operationId'] in seen): _fail()
            seen.add(value['operationId']);previous=digest
            if digest in (receipt['leaseSha256'],receipt['originalLeaseSha256']): records[digest]=value
        if previous!=receipt['leaseSha256']: _fail()
        original=records.get(receipt['originalLeaseSha256']);current=records.get(receipt['leaseSha256'])
        if (type(original) is not dict or type(current) is not dict or original.get('operationId')!=origin or original.get('operationScope')!='apply'
                or current.get('operationId')!=op or current.get('operationScope')!='reconcile' or current.get('reconcilesOperationId')!=origin
                or current.get('previousLeaseSha256')!=receipt['originalLeaseSha256'] or current.get('sequence')!=original.get('sequence')+1
                or any(item.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint'] or item.get('stableTargetFingerprint')!=profile['stableTargetFingerprint'] for item in (original,current))
                or original.get('runnerContainerId')!=profile['priorRunnerContainerId']
                or original.get('backend')!={'pid':profile['priorBackendPid'],'backendStartEpochMicros':profile['priorBackendStartEpochMicros'],'postmasterStartEpochMicros':profile['priorPostmasterStartEpochMicros']}): _fail()
        if topic_case:
            _topic_evidence(directory,key,profile,receipt,pending,pending_sha,intent,intent_sha,original)
        elif (pending.get('format')!='reader-production-release-pending/2' or pending.get('operationId')!=origin or pending.get('kind')!='apply' or pending.get('leaseSha256')!=receipt['originalLeaseSha256']
                or pending.get('stateStoreId')!=profile['stateStoreId'] or pending.get('stableTargetFingerprint')!=profile['stableTargetFingerprint']
                or pending.get('originalSourceFingerprint')!=profile['sourceCapabilityFingerprint'] or pending.get('runnerContainerId')!=original.get('runnerContainerId')
                or pending.get('backend')!=original.get('backend') or pending.get('originalImageId')!=original.get('imageId') or pending.get('originalBundleSha256')!=original.get('bundleSha256')
                or intent.get('format')!='reader-production-media-intent/1' or intent.get('operationId')!=origin or intent.get('leaseSha256')!=receipt['originalLeaseSha256']
                or intent.get('sourceFingerprint')!=profile['sourceCapabilityFingerprint'] or intent.get('stableTargetFingerprint')!=profile['stableTargetFingerprint']
                or intent.get('runnerContainerId')!=original.get('runnerContainerId') or intent.get('backend')!=original.get('backend')): _fail()
        if not topic_case:
            after=pending.get('after');mp=intent.get('pending')
            before=pending.get('before')
            if (type(before) is not dict or type(after) is not dict or type(mp) is not dict or mp.get('format')!='reader-private-media-pending/1'
                or mp.get('planSha256')!=intent.get('mediaPlanSha256') or mp.get('targetIdentitySha256')!=profile['stableTargetFingerprint']
                or mp.get('beforeDatabaseSha256')!=before.get('dataSha256') or mp.get('beforeMediaSha256')!=intent.get('beforeManifestSha256')
                or after.get('schemaSha256')!=receipt['schemaSha256'] or after.get('dataSha256')!=receipt['databaseSha256']
                or after.get('protectedPublicSha256')!=receipt['protectedPublicSha256'] or mp.get('afterDatabaseSha256')!=receipt['databaseSha256']
                or mp.get('afterMediaSha256')!=receipt['mediaSha256'] or intent.get('afterManifestSha256')!=receipt['mediaSha256']): _fail()
        for side in (() if topic_case else ('before','after')):
            chunks=intent.get(side+'ChunkHashes');entries=[]
            if type(chunks) is not list or len(chunks)>500: _fail()
            for index,expected in enumerate(chunks):
                name='media-manifest-'+origin+'-'+side+'-%06d.json'%index
                chunk,actual=_record(directory,name,key)
                if (actual!=expected or chunk.get('format')!='reader-production-media-manifest/1' or chunk.get('operationId')!=origin
                        or chunk.get('leaseSha256')!=intent['leaseSha256'] or chunk.get('sourceFingerprint')!=intent['sourceFingerprint']
                        or chunk.get('stableTargetFingerprint')!=intent['stableTargetFingerprint'] or chunk.get('mediaPlanSha256')!=intent['mediaPlanSha256']
                        or chunk.get('side')!=side or chunk.get('index')!=index or type(chunk.get('entries')) is not list
                        or not 0<len(chunk['entries'])<=200): _fail()
                entries.extend(chunk['entries'])
            if len(entries)>100000 or any(type(x) is not dict or set(x)!={'storageKey','size','sha256'} for x in entries): _fail()
            if any(type(x['storageKey']) is not str or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)',x['storageKey'])
                    or type(x['size']) is not int or not 0<=x['size']<=9007199254740991 or type(x['sha256']) is not str or not re.fullmatch(r'[a-f0-9]{64}',x['sha256']) for x in entries): _fail()
            entries.sort(key=lambda x:x['storageKey'])
            if len({x['storageKey'] for x in entries})!=len(entries) or hashlib.sha256(_canonical({'format':'reader-media-inventory/1','files':entries})).hexdigest()!=intent[side+'ManifestSha256']: _fail()
        native.assert_native_production_gate(gate)
        observed=diagnostics.observe_clone_database_inventory(gate,profile,candidate=True)
        media=observer.require_reviewed_media_facts(profile)
        if (observed['pgSchemaSha256']!=receipt['schemaSha256'] or observed['pgDataSha256']!=receipt['databaseSha256']
                or observed['protectedPublicSha256']!=receipt['protectedPublicSha256'] or observed['sequenceStateSha256']!=receipt['sequenceStateSha256']
                or media['mediaInventorySha256']!=receipt['mediaSha256'] or media['mediaStagePresent'] is not False): _fail()
        native.assert_native_production_gate(gate)
        if time.time_ns()//1000000>=attest._time(proof['expiresAt']): _fail()
        return {'format':'reader-cutover-native-terminal-observation/1','operationId':op,'sourceOperationId':origin,'terminalSha256':terminal_sha,
                'reconciliationSha256':receipt_sha,'databaseSha256':receipt['databaseSha256'],'mediaSha256':receipt['mediaSha256'],
                'sourceFingerprint':profile['sourceCapabilityFingerprint'],'stableTargetFingerprint':profile['stableTargetFingerprint'],
                'releaseAuthorized':False}
    finally:
        for i in range(len(master)):master[i]=0
        os.close(directory)

def prepare_reviewed_release_policy(gate):
    """Produce an unsigned Owner-review candidate from live host facts."""
    import host_network_quarantine as network
    import host_reader_source_freeze as freeze
    facts=observe_reviewed_release_terminal(gate);config,runner_sha,_,writer_sha=runner._config()
    source=freeze.require_reader_source_frozen();network_policy,_=network._policy()
    if network_policy['generation']!=config['generation'] or native._source_identity(source)!=gate.source_identity:_fail()
    nft=network._nft(['-j','list','table','inet',network._TABLE])
    policy={'format':'reader-clone-cutover-release/1','generation':config['generation'],'writerPolicySha256':writer_sha,
            'runnerPolicySha256':runner_sha,'profileSha256':gate.policy['profileSha256'],'operationId':facts['operationId'],
            'sourceOperationId':facts['sourceOperationId'],'terminalSha256':facts['terminalSha256'],'reconciliationSha256':facts['reconciliationSha256'],
            'sourceFreezeGeneration':source['generation'],'pgContainerId':gate.session._pg_policy['containerId'],
            'pgVolumeName':gate.session._pg_policy['volumeName'],'mediaVolumeName':config['mediaVolume'],
            'stateVolumeName':config['stateVolume'],'networkNftSha256':hashlib.sha256(nft).hexdigest()}
    native.assert_native_production_gate(gate)
    return {'format':'reader-clone-cutover-release-candidate/1','policy':policy,'releaseAuthorized':False}


def _release_policy():
    raw=approval._read_file('cutover-release.json',0o600,8192)
    policy=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    fields={'format','generation','writerPolicySha256','runnerPolicySha256','profileSha256','operationId','sourceOperationId',
            'terminalSha256','reconciliationSha256','sourceFreezeGeneration','pgContainerId','pgVolumeName','mediaVolumeName','stateVolumeName','networkNftSha256'}
    if (type(policy) is not dict or set(policy)!=fields or policy['format']!='reader-clone-cutover-release/1'
            or any(type(policy[k]) is not str or not re.fullmatch(r'[a-f0-9]{64}',policy[k]) for k in ('generation','writerPolicySha256','runnerPolicySha256','profileSha256','terminalSha256','reconciliationSha256','sourceFreezeGeneration','pgContainerId','networkNftSha256'))
            or any(type(policy[k]) is not str or not attest._UUID.fullmatch(policy[k]) for k in ('operationId','sourceOperationId'))
            or any(type(policy[k]) is not str or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}',policy[k]) for k in ('pgVolumeName','mediaVolumeName','stateVolumeName'))): _fail()
    return policy,hashlib.sha256(raw).hexdigest()

class _ReleaseJournal:
    def __init__(self):
        self.directory=paths._open_root_controlled_path('/var/lib/reader-workbench/cutover-release');self.lock=None
        try:
            self.identity=backup._id(backup._dir(self.directory,True));self.mount=backup._mount(self.directory,('ext4','xfs'))
            self.lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=self.directory)
            self.lock_id=backup._id(backup._file(self.lock,0o600,True));fcntl.flock(self.lock,fcntl.LOCK_EX|fcntl.LOCK_NB);self.check()
            if os.listdir(self.directory)!=['.lock']: _fail()
        except BaseException:self.close();raise
    def check(self):
        if (backup._id(backup._dir(self.directory,True))!=self.identity or backup._mount(self.directory,('ext4','xfs'))!=self.mount
                or backup._id(os.stat('/var/lib/reader-workbench/cutover-release',follow_symlinks=False))!=self.identity
                or backup._id(backup._file(self.lock,0o600,True))!=self.lock_id or backup._id(os.stat('.lock',dir_fd=self.directory,follow_symlinks=False))!=self.lock_id): _fail()
    def write(self,name,value):
        if not re.fullmatch(r'(?:00-intent|01-hba-intent|02-hba-done|03-pg-stop-intent|04-pg-stop-done|05-network-intent|06-network-done|07-media-intent|08-media-done|09-complete)\.json',name): _fail()
        self.check();body=(json.dumps(value,sort_keys=True,separators=(',',':'))+'\n').encode('ascii')
        fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=self.directory)
        try:
            view=memoryview(body)
            while view:
                n=os.write(fd,view)
                if n<=0:_fail()
                view=view[n:]
            backup._file(fd,0o600,limit=8192);os.fsync(fd)
        finally:os.close(fd)
        os.fsync(self.directory);self.check()
    def close(self):
        if self.lock is not None:os.close(self.lock);self.lock=None
        os.close(self.directory)

def _saved(name):
    directory=paths._open_root_controlled_path('/var/lib/reader-workbench/pg-container-fence')
    try:
        backup._dir(directory,True)
        fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
        try:
            st=backup._file(fd,0o600,limit=131072);data=backup._read(fd,st)
            if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat(name,dir_fd=directory,follow_symlinks=False))!=backup._content_id(st):_fail()
            return data
        finally:os.close(fd)
    finally:os.close(directory)

def _restore_hba(policy):
    import host_container_hba_control as control
    import host_container_hba_snapshot as snapshot
    original=_saved('original.hba');attrs_json=json.loads(_saved('original-xattrs.json').decode('ascii'),object_pairs_hook=writer._unique)
    if hashlib.sha256(original).hexdigest()!=policy['hbaSha256'] or type(attrs_json) is not dict or not set(attrs_json)<={'security.selinux','system.posix_acl_access'}:_fail()
    attrs={}
    for key,value in attrs_json.items():
        if type(value) is not str:_fail()
        try:decoded=base64.b64decode(value,validate=True)
        except Exception:_fail()
        if base64.b64encode(decoded).decode('ascii')!=value:_fail()
        attrs[key]=decoded
    path=snapshot._container(policy);pidfd=os.pidfd_open(policy['serverPid'],0);directory=None;old=None
    try:
        control._alive(policy,path,pidfd);directory=paths._open_root_controlled_path(path);old=os.open('pg_hba.conf',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
        st=os.fstat(old)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid!=policy['hbaUid'] or st.st_gid!=policy['hbaGid'] or stat.S_IMODE(st.st_mode)!=policy['hbaMode']
                or st.st_nlink!=1 or control._read(old,st.st_size)!=control._hba(policy) or control._attrs(old)!=attrs):_fail()
        loaded=control._psql(policy,'SELECT extract(epoch FROM pg_catalog.pg_conf_load_time())::text')
        name='.reader-cutover-'+policy['generation'][:24];fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory)
        try:
            os.fchown(fd,policy['hbaUid'],policy['hbaGid']);os.fchmod(fd,policy['hbaMode']);view=memoryview(original)
            while view:
                n=os.write(fd,view)
                if n<=0:_fail()
                view=view[n:]
            for k,v in attrs.items():os.setxattr(fd,k,v)
            if control._attrs(fd)!=attrs:_fail()
            os.fsync(fd)
        finally:os.close(fd)
        control._alive(policy,path,pidfd)
        if snapshot._stamp(os.fstat(old))!=snapshot._stamp(st) or snapshot._stamp(os.stat('pg_hba.conf',dir_fd=directory,follow_symlinks=False))!=snapshot._stamp(st):_fail()
        os.replace(name,'pg_hba.conf',src_dir_fd=directory,dst_dir_fd=directory);os.fsync(directory)
        verify=os.open('pg_hba.conf',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
        try:
            installed=os.fstat(verify);inside=os.stat('/proc/%d/root/var/lib/postgresql/data/pg_hba.conf'%policy['serverPid'])
            if (not stat.S_ISREG(installed.st_mode) or installed.st_uid!=policy['hbaUid'] or installed.st_gid!=policy['hbaGid']
                    or stat.S_IMODE(installed.st_mode)!=policy['hbaMode'] or installed.st_nlink!=1
                    or snapshot._stamp(installed)!=snapshot._stamp(inside) or control._attrs(verify)!=attrs
                    or control._read(verify,installed.st_size)!=original):_fail()
        finally:os.close(verify)
        if control._psql(policy,'SELECT pg_catalog.pg_reload_conf()')!='t':_fail()
        deadline=time.monotonic()+10
        while control._psql(policy,'SELECT extract(epoch FROM pg_catalog.pg_conf_load_time())::text')==loaded:
            if time.monotonic()>=deadline:_fail()
            time.sleep(0.05)
        if control._psql(policy,'SELECT count(*) FROM pg_catalog.pg_hba_file_rules WHERE error IS NOT NULL')!='0':_fail()
    finally:
        for fd in (old,directory,pidfd):
            if fd is not None:os.close(fd)

def _unmount(path,preserve_base=False):
    if not paths._has_exact_mount(path):_fail()
    if preserve_base:
        import host_media_process_audit as media_audit
        entries=[x for x in media_audit._mounts('self') if x[2]==path]
        if len(entries)!=2 or entries[0][:2]!=entries[1][:2] or not os.statvfs(path).f_flag&os.ST_RDONLY:_fail()
        before=os.stat(path,follow_symlinks=False)
    else:paths._private_mount_topology(path)
    libc=ctypes.CDLL(None,use_errno=True)
    if libc.umount2(ctypes.c_char_p(os.fsencode(path)),0)!=0:_fail()
    if preserve_base:
        remaining=[x for x in media_audit._mounts('self') if x[2]==path]
        after=os.stat(path,follow_symlinks=False)
        if len(remaining)!=1 or remaining[0][:2]!=entries[0][:2] or os.statvfs(path).f_flag&os.ST_RDONLY or (before.st_dev,before.st_ino)!=(after.st_dev,after.st_ino):_fail()
    elif paths._has_exact_mount(path):_fail()

def execute_reviewed_clone_release(gate):
    """One-way reviewed handoff; source freeze is intentionally retained."""
    import host_network_quarantine as network
    import host_reader_source_freeze as freeze
    policy,digest=_release_policy();facts=observe_reviewed_release_terminal(gate)
    config,runner_sha,wp,writer_sha=runner._config();source=freeze.require_reader_source_frozen();network_policy,_=network._policy()
    if (policy['generation']!=config['generation'] or policy['writerPolicySha256']!=writer_sha or policy['runnerPolicySha256']!=runner_sha
            or policy['profileSha256']!=gate.policy['profileSha256'] or policy['operationId']!=facts['operationId'] or policy['sourceOperationId']!=facts['sourceOperationId']
            or policy['terminalSha256']!=facts['terminalSha256'] or policy['reconciliationSha256']!=facts['reconciliationSha256']
            or policy['sourceFreezeGeneration']!=source['generation'] or policy['pgContainerId']!=gate.session._pg_policy['containerId']
            or policy['pgVolumeName']!=gate.session._pg_policy['volumeName'] or policy['mediaVolumeName']!=config['mediaVolume']
            or policy['stateVolumeName']!=config['stateVolume']):_fail()
    nft=network._nft(['-j','list','table','inet',network._TABLE])
    if hashlib.sha256(nft).hexdigest()!=policy['networkNftSha256'] or network_policy['generation']!=config['generation']:_fail()
    journal=_ReleaseJournal()
    try:
        approval.consume_host_approval('cutover-release',config['generation'],writer_sha,digest,wp['ownerPublicKeySha256'])
        if _release_policy()!=(policy,digest) or observe_reviewed_release_terminal(gate)!=facts or freeze.require_reader_source_frozen()['generation']!=source['generation']:_fail()
        journal.write('00-intent.json',{'format':'reader-clone-cutover-release-intent/1','policySha256':digest,'operationId':facts['operationId'],'terminalSha256':facts['terminalSha256']})
        native.close_native_production_gate(gate)
        def frozen():
            current=freeze.require_reader_source_frozen()
            if native._source_identity(current)!=gate.source_identity:_fail()
        pg=gate.session._pg_policy
        frozen();runner._container(config);journal.write('01-hba-intent.json',{'policySha256':digest})
        import host_container_hba_control as pg_control
        if (pg_control._psql(pg,"SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE pid<>pg_catalog.pg_backend_pid() AND backend_type IN ('client backend','walsender')")!='0'
                or pg_control._psql(pg,'SELECT count(*) FROM pg_catalog.pg_prepared_xacts')!='0'):_fail()
        _restore_hba(pg);frozen();journal.write('02-hba-done.json',{'policySha256':digest,'originalHbaSha256':pg['hbaSha256']})
        frozen();runner._container(config);journal.write('03-pg-stop-intent.json',{'policySha256':digest,'containerId':pg['containerId']})
        docker._exec(['container','kill','--signal','SIGTERM',pg['containerId']]);deadline=time.monotonic()+30
        while True:
            state=json.loads(docker._exec(['container','inspect','--format','{{json .State.Running}}',pg['containerId']]).strip())
            if state is False:break
            if state is not True or time.monotonic()>=deadline:_fail()
            frozen();time.sleep(0.2)
        exit_code=json.loads(docker._exec(['container','inspect','--format','{{json .State.ExitCode}}',pg['containerId']]).strip())
        if type(exit_code) is not int or exit_code!=0:_fail()
        frozen();journal.write('04-pg-stop-done.json',{'policySha256':digest,'containerId':pg['containerId']})
        journal.write('05-network-intent.json',{'policySha256':digest,'nftSha256':policy['networkNftSha256']})
        if hashlib.sha256(network._nft(['-j','list','table','inet',network._TABLE])).hexdigest()!=policy['networkNftSha256']:_fail()
        network._nft(['delete','table','inet',network._TABLE]);frozen();journal.write('06-network-done.json',{'policySha256':digest})
        media='/var/lib/docker/volumes/'+config['mediaVolume']+'/_data';alias=runner._MEDIA_WRITE_ALIAS
        import host_fresh_media_volume as fresh_media
        fresh_media.require_isolated_media_for_cutover(source['generation'],config['mediaVolume'])
        original=os.stat(media,follow_symlinks=False);alternate=os.stat(alias,follow_symlinks=False)
        if (original.st_dev,original.st_ino)!=(alternate.st_dev,alternate.st_ino) or not os.statvfs(media).f_flag&os.ST_RDONLY or os.statvfs(alias).f_flag&os.ST_RDONLY:_fail()
        journal.write('07-media-intent.json',{'policySha256':digest,'mediaVolume':config['mediaVolume']})
        alias_parent=os.path.dirname(alias);parent_before=os.stat(alias_parent,follow_symlinks=False)
        _unmount(alias);frozen();_unmount(alias_parent);frozen()
        parent_after=os.stat(alias_parent,follow_symlinks=False)
        if (parent_before.st_dev,parent_before.st_ino)!=(parent_after.st_dev,parent_after.st_ino):_fail()
        _unmount(media,preserve_base=True)
        final_media=os.stat(media,follow_symlinks=False)
        if (os.statvfs(media).f_flag&os.ST_RDONLY or (final_media.st_dev,final_media.st_ino)!=(original.st_dev,original.st_ino)
                or runner._config()[1]!=runner_sha):_fail()
        frozen();journal.write('08-media-done.json',{'policySha256':digest,'mediaVolume':config['mediaVolume']})
        journal.write('09-complete.json',{'format':'reader-clone-cutover-ready/1','policySha256':digest,'sourceLockRetained':True})
        return {'format':'reader-clone-cutover-ready/1','sourceLockRetained':True,'clonePgStopped':True,'trafficSwitched':False,'mayReleaseOldReader':False}
    finally:journal.close()
