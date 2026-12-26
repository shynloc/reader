#!/usr/bin/python3 -I
"""Assemble the fixed runner bootstrap from a live host proof and Owner review.

Only the in-process clone holder can call this. All paths and signers are fixed;
no private keys are supplied or generated. An interrupted create is retained.
"""
import base64
import hashlib
import json
import os
import re
import stat
import time

import host_hba_backup as backup
import host_media_attestation as attest
import host_media_quarantine as media
import host_production_authority as native
import host_production_diagnostics as diagnostics
import host_production_runner as runner
import host_quarantine_approval as approval
import host_writer_quarantine as writer

_STATE=('stableTargetFingerprint','stateStoreId','stateVolumeName','stateVolumeIdentitySha256','stateDestination','stateCanonicalPath','stateDevice','stateInode','stateMarkerSha256','stateUid','stateGid','stateMode','stateMarkerUid','stateMarkerGid','stateMarkerMode','stateMarkerRegular','stateMarkerSymlink','stateMarkerLinks','stateMountType','statePersistent','stateOnTmpfs','stateReadWrite')
_INPUT=('format','reviewId','profileSha256','hostPublicKeySha256','sourceFingerprint','sourceSha256','envelopeSha256','imageId','runnerContainerId','windowGeneration','operation','issuedAt','expiresAt')
_SOURCE=('sourceId','bootId','instanceId','jobId','receiptSha256','artifactId','cipherSha256','plaintextSha256','databaseSha256','schemaSha256')
_MEDIA=('format','scope','sourceOperationId','intentSha256','baseHostBindingFingerprint','stateStoreId','operationId','windowGeneration','runnerContainerId','sourceFingerprint','sourceMediaInventorySha256','restorePlanSha256','planReceiptSha256','databaseBeforeSha256','databaseAfterSha256','migrationTimestamp','planSha256','mediaBeforeSha256','mediaAfterSha256','stableTargetFingerprint','issuedAt','expiresAt','nonce')

def _fail(): raise RuntimeError('Reviewed bootstrap unavailable or changed.')

def ensure_client_config(gate):
    """Create the fixed client identity for this gate, without overwriting."""
    import host_release_service as service
    native.assert_native_production_gate(gate)
    config={'profileSha256':gate.policy['profileSha256'],'generation':gate.policy['generation']}
    service._control_dir()
    directory=media._open_root_controlled_path(runner._CONTROL_HOST)
    try:
        try: fd=os.open('client.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory)
        except FileExistsError: fd=None
        if fd is not None:
            try:
                os.fchown(fd,0,0);os.fchmod(fd,0o644)
                data=(json.dumps(config,separators=(',',':'))+'\n').encode('ascii');view=memoryview(data)
                while view:
                    count=os.write(fd,view)
                    if count<=0: _fail()
                    view=view[count:]
                os.fsync(fd)
            finally: os.close(fd)
            os.fsync(directory)
        service._client_config(config)
    finally: os.close(directory)
    native.assert_native_production_gate(gate)

def sign_reviewed_media_claim(gate, proof):
    """Host countersigns only an Owner-signed claim in the live clone window."""
    native.assert_native_production_gate(gate)
    if getattr(gate,'media_claim_signed',False) or type(proof) is not dict: _fail()
    profile,request_raw,_,_=diagnostics._review(gate.policy['profileSha256'])
    request=json.loads(approval._read_file('media-sign-request.json',0o600,16384).decode('utf8'),object_pairs_hook=writer._unique)
    if (type(request) is not dict or set(request)!={'format','claim','ownerSignature'}
            or request['format']!='reader-host-media-sign-request/1' or type(request['claim']) is not dict
            or set(request['claim'])!=set(_MEDIA)): _fail()
    claim=request['claim'];zero='0'*64
    hashes=('baseHostBindingFingerprint','runnerContainerId','sourceFingerprint','sourceMediaInventorySha256','restorePlanSha256','planReceiptSha256','databaseBeforeSha256','databaseAfterSha256','planSha256','mediaBeforeSha256','mediaAfterSha256','stableTargetFingerprint','nonce')
    if (claim['format']!='reader-production-media-review/3' or any(type(claim[k]) is not str or not re.fullmatch(r'[a-f0-9]{64}',claim[k]) for k in hashes)
            or any(type(claim[k]) is not str or not attest._UUID.fullmatch(claim[k]) for k in ('stateStoreId','operationId','windowGeneration'))): _fail()
    issued,expires,migration=(attest._time(claim[k]) for k in ('issuedAt','expiresAt','migrationTimestamp'))
    now=time.time_ns()//1000000
    if (not attest._time(proof['issuedAt'])<=issued<=now<expires<=attest._time(proof['expiresAt'])
            or expires-issued>900000 or migration>issued or claim['scope']!='reconcile' and issued-migration>86400000): _fail()
    unsigned_proof={k:v for k,v in proof.items() if k!='signature'}
    public=approval._read_file('host-public-key.der',0o644,44); owner=approval._read_file('owner-key.der',0o644,44)
    wp,_=writer._policy();host_sha=hashlib.sha256(public).hexdigest()
    owner_request=json.loads(request_raw.decode('utf8'),object_pairs_hook=writer._unique)
    if (hashlib.sha256(owner).hexdigest()!=wp['ownerPublicKeySha256'] or proof.get('profileSha256')!=gate.policy['profileSha256']
            or owner_request['ownerReview']['hostPublicKeySha256']!=host_sha): _fail()
    approval._signature(attest._HOST_DOMAIN_V4+attest._canonical(unsigned_proof),attest._signature(proof.get('signature')),public)
    authority_sha=hashlib.sha256(attest._canonical({'format':'reader-reviewed-host-authority/2','profileSha256':gate.policy['profileSha256'],'publicKeySha256':host_sha})).hexdigest()
    attestation_sha=hashlib.sha256(attest._HOST_DOMAIN_V4+attest._canonical(unsigned_proof)).hexdigest()
    binding_sha=hashlib.sha256(attest._canonical({'authoritySha256':authority_sha,'attestationSha256':attestation_sha,'nonce':proof['nonce']})).hexdigest()
    if (claim['baseHostBindingFingerprint']!=binding_sha or claim['stateStoreId']!=profile['stateStoreId']
            or claim['operationId']!=profile['operationId'] or claim['windowGeneration']!=profile['windowGeneration']
            or claim['runnerContainerId']!=profile['runnerContainerId'] or claim['sourceFingerprint']!=profile['sourceCapabilityFingerprint']
            or claim['stableTargetFingerprint']!=profile['stableTargetFingerprint']): _fail()
    if claim['scope']=='plan':
        if (profile['operationScope']!='read-only-plan' or profile.get('planningKind')!='restore'
                or claim['sourceOperationId']!='' or claim['intentSha256']!='' or claim['restorePlanSha256']!=zero
                or claim['planReceiptSha256']!=zero or claim['databaseAfterSha256']!=zero or claim['databaseBeforeSha256']!=profile['pgDataSha256']): _fail()
    elif claim['scope']=='apply':
        if (profile['operationScope']!='apply' or claim['sourceOperationId']!='' or claim['intentSha256']!=''
                or claim['planReceiptSha256']==zero or claim['restorePlanSha256']!=profile.get('approvedRestorePlanSha256')
                or claim['databaseBeforeSha256']!=profile['pgDataSha256']): _fail()
    elif claim['scope']=='reconcile':
        if (profile['operationScope']!='reconcile' or profile.get('checkpointKind')!='apply'
                or claim['sourceOperationId']!=profile.get('checkpointOperationId')
                or type(claim['intentSha256']) is not str or not re.fullmatch(r'[a-f0-9]{64}',claim['intentSha256'])): _fail()
    else: _fail()
    if claim['databaseBeforeSha256']==claim['databaseAfterSha256']: _fail()
    if claim['scope']!='reconcile' and claim['mediaBeforeSha256']!=profile['mediaInventorySha256']: _fail()
    payload=b'reader-workbench:production-media-review:v3\0'+attest._canonical(claim)
    approval._signature(payload,attest._signature(request['ownerSignature']),owner)
    import host_media_observer as observer
    observer.require_reviewed_media_facts(profile);native.assert_native_production_gate(gate)
    private=bytearray(approval._read_file('host-signing-key.der',0o600,48))
    try:
        if len(private)!=48 or not bytes(private).startswith(attest._PKCS8_PREFIX) or attest._crypto('public',private)!=public: _fail()
        signed=attest._crypto('sign',private,payload);native.assert_native_production_gate(gate)
        observer.require_reviewed_media_facts(profile)
        if not issued<=time.time_ns()//1000000<expires: _fail()
        gate.media_claim_signed=True
        gate.media_claim=dict(claim)
        gate.media_binding_fingerprint=hashlib.sha256(attest._canonical({'reviewSha256':hashlib.sha256(payload).hexdigest(),'base':binding_sha,'owner':hashlib.sha256(owner).hexdigest(),'host':host_sha})).hexdigest()
        return {'format':'reader-host-media-signature/1','hostSignature':base64.urlsafe_b64encode(signed).decode('ascii').rstrip('=')}
    finally:
        for i in range(len(private)): private[i]=0
def _envelope():
    digest=runner._input_hash('envelope.json',32*1024*1024)
    directory=media._open_root_controlled_path(runner._INPUT_HOST)
    try:
        fd=os.open('envelope.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=directory)
        try:
            st=os.fstat(fd)
            if (not stat.S_ISREG(st.st_mode) or st.st_uid!=100 or st.st_nlink!=1 or st.st_mode & 0o077
                    or not 0<st.st_size<=32*1024*1024 or not backup._known_xattrs(fd)): _fail()
            data=backup._read(fd,st)
            if (hashlib.sha256(data).hexdigest()!=digest or backup._content_id(os.fstat(fd))!=backup._content_id(st)
                    or backup._content_id(os.stat('envelope.json',dir_fd=directory,follow_symlinks=False))!=backup._content_id(st)
                    or runner._input_hash('envelope.json',32*1024*1024)!=digest): _fail()
            value=json.loads(data.decode('utf8'),object_pairs_hook=writer._unique)
            return digest,value
        finally: os.close(fd)
    finally: os.close(directory)

def _read_control():
    directory=media._open_root_controlled_path(runner._CONTROL_HOST)
    try:
        st=os.fstat(directory)
        if (not stat.S_ISDIR(st.st_mode) or st.st_uid!=0 or st.st_gid!=101 or stat.S_IMODE(st.st_mode)!=0o750
                or not backup._known_xattrs(directory)): _fail()
        fd=os.open('bootstrap.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=directory)
        try:
            item=os.fstat(fd)
            if (not stat.S_ISREG(item.st_mode) or item.st_uid!=0 or item.st_gid!=101 or item.st_nlink!=1
                    or stat.S_IMODE(item.st_mode)!=0o640 or not 0<item.st_size<=1048576 or not backup._known_xattrs(fd)): _fail()
            data=backup._read(fd,item)
            if (backup._content_id(os.fstat(fd))!=backup._content_id(item)
                    or backup._content_id(os.stat('bootstrap.json',dir_fd=directory,follow_symlinks=False))!=backup._content_id(item)
                    or backup._id(os.stat(runner._CONTROL_HOST,follow_symlinks=False))!=backup._id(st)): _fail()
            return hashlib.sha256(data).hexdigest()
        finally: os.close(fd)
    finally: os.close(directory)

def assemble_reviewed_bootstrap(gate, proof):
    native.assert_native_production_gate(gate)
    config,_,wp,_=runner._config()
    if config['format']!='reader-production-runner/4' or getattr(gate,'bootstrap',None) is not None: _fail()
    profile,request,_,_=diagnostics._review(gate.policy['profileSha256'])
    public=approval._read_file('host-public-key.der',0o644,44)
    owner=approval._read_file('owner-key.der',0o644,44)
    review=json.loads(approval._read_file('runner-input-review.json',0o600,8192).decode('utf8'),object_pairs_hook=writer._unique)
    if type(review) is not dict or set(review)!=set(_INPUT)|{'signature'}: _fail()
    unsigned={key:review[key] for key in _INPUT}
    approval._signature(b'reader-workbench:production-runner-input-review:v1\0'+attest._canonical(unsigned),attest._signature(review['signature']),owner)
    now=time.time_ns()//1000000
    issued,expires=attest._time(review['issuedAt']),attest._time(review['expiresAt'])
    envelope_sha,envelope=_envelope()
    interactive=(type(envelope) is dict and envelope.get('format')=='reader-production-topic-envelope/1'
                 and envelope.get('action') in ('authorize-execution','execute-joint'))
    if (review['format']!='reader-production-runner-input-review/1' or not attest._UUID.fullmatch(str(review['reviewId']))
            or not issued<=now<expires or expires-issued>900000 or hashlib.sha256(owner).hexdigest()!=wp['ownerPublicKeySha256']
            or review['profileSha256']!=gate.policy['profileSha256'] or review['hostPublicKeySha256']!=hashlib.sha256(public).hexdigest()
            or review['sourceFingerprint']!=profile['sourceCapabilityFingerprint'] or review['sourceSha256']!=config['sourceSha256']
            or review['envelopeSha256']!=envelope_sha or review['imageId']!=config['runnerImage']
            or review['runnerContainerId']!=config['runnerId'] or review['windowGeneration']!=profile['windowGeneration']
            or review['operation']!=profile['operationScope'] or review['operation'] not in ('prepare','read-only-plan','apply','reconcile')): _fail()
    if type(proof) is not dict or proof.get('format')!='reader-production-host-attestation/4': _fail()
    sig=attest._signature(proof.get('signature')); unsigned_proof={k:v for k,v in proof.items() if k!='signature'}
    approval._signature(attest._HOST_DOMAIN_V4+attest._canonical(unsigned_proof),sig,public)
    if (proof.get('profileSha256')!=gate.policy['profileSha256'] or any(proof.get(k)!=v for k,v in profile.items() if k!='format')
            or not attest._time(proof['issuedAt'])<=now<attest._time(proof['expiresAt'])): _fail()
    if type(envelope) is not dict: _fail()
    if envelope.get('format')=='reader-production-topic-envelope/1': envelope=envelope.get('mediaEnvelope')
    if type(envelope) is dict and envelope.get('format')=='reader-production-media-envelope/3': envelope=envelope.get('releaseEnvelope')
    req=json.loads(request.decode('utf8'),object_pairs_hook=writer._unique)
    if (type(envelope) is not dict or envelope.get('hostProfile')!=profile or envelope.get('hostAttestation')!=proof
            or envelope.get('ownerReview')!=req['ownerReview'] or envelope.get('hostPublicKeySpkiBase64')!=base64.b64encode(public).decode('ascii')): _fail()
    source=envelope.get('source')
    if (type(source) is not dict or set(source)!=set(_SOURCE) or any(source[k]!=profile.get(k) for k in _SOURCE)
            or hashlib.sha256(attest._canonical(source)).hexdigest()!=profile['sourceCapabilityFingerprint']): _fail()
    state={'format':'reader-production-release-state-profile/2',**{key:profile[key] for key in _STATE}}
    if envelope.get('stateProfile')!=state: _fail()
    result={'format':'reader-production-runner-bootstrap/1','hostProfile':profile,'stateProfile':state,
            'hostPublicKeySpkiBase64':base64.b64encode(public).decode('ascii'),'hostAttestation':proof,'runnerInputReview':review}
    data=(json.dumps(result,sort_keys=True,separators=(',',':'),ensure_ascii=True)+'\n').encode('ascii')
    if len(data)>1048576: _fail()
    native.assert_native_production_gate(gate)
    directory=media._open_root_controlled_path(runner._CONTROL_HOST)
    try:
        st=os.fstat(directory)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid!=0 or st.st_gid!=101 or stat.S_IMODE(st.st_mode)!=0o750 or not backup._known_xattrs(directory): _fail()
        fd=os.open('bootstrap.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory)
        try:
            os.fchown(fd,0,101);os.fchmod(fd,0o640)
            view=memoryview(data)
            while view:
                count=os.write(fd,view)
                if count<=0: _fail()
                view=view[count:]
            os.fsync(fd)
        finally: os.close(fd)
        os.fsync(directory)
        if backup._id(os.stat(runner._CONTROL_HOST,follow_symlinks=False))!=backup._id(st): _fail()
    finally: os.close(directory)
    digest=_read_control()
    if digest!=hashlib.sha256(data).hexdigest(): _fail()
    native.assert_native_production_gate(gate)
    gate.bootstrap=(digest,envelope_sha,attest._time(proof['expiresAt']),expires,interactive)
    return {'format':'reader-production-bootstrap-created/1','bootstrapSha256':digest,'envelopeSha256':envelope_sha}

def require_assembled_bootstrap(gate):
    native.assert_native_production_gate(gate)
    item=getattr(gate,'bootstrap',None);now=time.time_ns()//1000000
    if (type(item) is not tuple or len(item)!=5 or type(item[4]) is not bool or now>=item[2] or now>=item[3]
            or _read_control()!=item[0] or runner._input_hash('envelope.json',32*1024*1024)!=item[1]): _fail()
    return item[1]


def archive_completed_stage(gate):
    """Retain signed inputs by exclusive hard-link then unlink the active name.

    Only after a normal runner finish and while the holder still owns the
    fence. Any partial transition is retained and cannot be automatically
    retried. The caller revokes the old gate before changing its policy files.
    """
    operation=getattr(gate,'stage_completed',None)
    if type(operation) is not str or not attest._UUID.fullmatch(operation): _fail()
    require_assembled_bootstrap(gate)
    runner._container(runner._config()[0]);native.assert_native_production_gate(gate)
    gate.session.advance_reviewed_runner_stage(gate)
    native.close_native_production_gate(gate)
    sets=((runner._CONTROL_HOST,('bootstrap.json','client.json')),
          (runner._INPUT_HOST,('envelope.json',)),
          ('/etc/reader-workbench',('clone-gate.json','clone-gate-approval.json','host-attestation-request.json',
                                    'production-runner-approval.json','runner-input-review.json','profile-candidate-request.json',
                                    'media-sign-request.json','topic-observe-request.json','topic-sign-request.json','reconcile-observation-request.json','media-observation.json')))
    for path,names in sets:
        directory=media._open_root_controlled_path(path)
        try:
            parent=os.fstat(directory)
            if parent.st_uid!=0 or parent.st_mode&0o022 or not backup._known_xattrs(directory): _fail()
            for name in names:
                try: fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
                except FileNotFoundError:
                    if name=='media-sign-request.json' and not getattr(gate,'media_claim_signed',False): continue
                    if name in ('topic-observe-request.json','topic-sign-request.json','reconcile-observation-request.json'): continue
                    raise
                try:
                    before=os.fstat(fd)
                    if (not stat.S_ISREG(before.st_mode) or before.st_nlink!=1 or before.st_uid not in (0,100)
                            or before.st_mode&0o022 or not backup._known_xattrs(fd)
                            or backup._content_id(os.stat(name,dir_fd=directory,follow_symlinks=False))!=backup._content_id(before)): _fail()
                    if not 0<before.st_size<=32*1024*1024: _fail()
                    content=backup._read(fd,before);content_sha=hashlib.sha256(content).hexdigest()
                    if (backup._content_id(os.fstat(fd))!=backup._content_id(before)
                            or name=='envelope.json' and content_sha!=gate.bootstrap[1]
                            or name=='bootstrap.json' and content_sha!=gate.bootstrap[0]): _fail()
                    saved='stage-'+operation+'-'+name
                    os.link(name,saved,src_dir_fd=directory,dst_dir_fd=directory,follow_symlinks=False)
                    linked=os.stat(saved,dir_fd=directory,follow_symlinks=False)
                    if (linked.st_dev,linked.st_ino,linked.st_nlink)!=(before.st_dev,before.st_ino,2): _fail()
                    os.fsync(directory)
                    os.unlink(name,dir_fd=directory);os.fsync(directory)
                    saved_stat=os.stat(saved,dir_fd=directory,follow_symlinks=False)
                    if (saved_stat.st_dev,saved_stat.st_ino,saved_stat.st_nlink)!=(before.st_dev,before.st_ino,1): _fail()
                    if (hashlib.sha256(backup._read(fd,saved_stat)).hexdigest()!=content_sha
                            or backup._content_id(os.fstat(fd))!=backup._content_id(saved_stat)): _fail()
                    # The input envelope was runner-owned for read access. Once
                    # archived, make its evidence root-only before another run.
                    os.fchown(fd,0,0);os.fchmod(fd,0o600);os.fsync(fd);os.fsync(directory)
                finally: os.close(fd)
            if backup._id(os.stat(path,follow_symlinks=False))!=backup._id(parent): _fail()
        finally: os.close(directory)
    return {'format':'reader-production-stage-archived/1','operationId':operation,'automaticRetry':False}
