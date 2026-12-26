#!/usr/bin/python3 -I
"""Create only the initial reviewed PREPARING anchor in an empty journal."""
import fcntl,hashlib,json,os,re,stat,time
import host_hba_backup as backup
import host_media_quarantine as paths
import host_quarantine_approval as approval
import host_reader_source_freeze as source
import host_production_authority as native
import host_release_peer as peer
import host_writer_quarantine as writer

def _fail():raise RuntimeError('Maintenance genesis unavailable or changed.')

def create():
    peer._host_namespace();backup._security_visibility()
    policy,policy_sha=writer._policy();frozen=source.require_reader_source_frozen()
    if frozen['generation']!=policy['generation'] or frozen.get('lockHeld') is not True:_fail()
    source_identity=native._source_identity(frozen)
    pub=approval._read_file('owner-key.der',0o644,44)
    if hashlib.sha256(pub).hexdigest()!=policy['ownerPublicKeySha256']:_fail()
    raw=approval._read_file('writer-approval.json',0o600,8192);review=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    fields={'format','scope','generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256','nonce','issuedAtMs','expiresAtMs','signature'}
    if (type(review) is not dict or set(review)!=fields or review['format']!='reader-host-quarantine-review/1' or review['scope']!='writers'
            or review['generation']!=policy['generation'] or review['writerPolicySha256']!=policy_sha or review['pgPolicySha256']!=policy['pgFencePolicySha256']
            or review['ownerPublicKeySha256']!=policy['ownerPublicKeySha256'] or type(review['nonce']) is not str or not re.fullmatch(r'[a-f0-9]{64}',review['nonce'])
            or type(review['issuedAtMs']) is not int or type(review['expiresAtMs']) is not int or not 0<review['expiresAtMs']-review['issuedAtMs']<=900000
            or not review['issuedAtMs']<=time.time_ns()//1000000<review['expiresAtMs']):_fail()
    from host_media_attestation import _signature
    signature=_signature(review['signature']);unsigned={k:v for k,v in review.items() if k!='signature'}
    approval._signature(approval._DOMAIN+approval._canonical(unsigned),signature,pub)
    replay=approval._ReplayStore()
    try:
        records,_,_,_=replay.read_all(policy['ownerPublicKeySha256'])
        if any(item.get('scope') in ('writers','fence-holder') for item in records):
            from host_retirement_window import verified_replay_prefix
            verified_replay_prefix(records,pub,policy['generation'])
    finally:replay.close()
    directory=paths._open_root_controlled_path('/var/lib/reader-workbench/maintenance-journal')
    try:
        initial=backup._id(backup._dir(directory,True));mount=backup._mount(directory,('ext4','xfs'))
        lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
        try:
            lock_id=backup._id(backup._file(lock,0o600,True));fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            if sorted(os.listdir(directory))!=['.lock'] or writer._policy()!=(policy,policy_sha) or native._source_identity(source.require_reader_source_frozen())!=source_identity:_fail()
            # Check no earlier physical fence component has an intent.
            for name in ('fence-lifetime','network-fence','media-fence','pg-container-fence','production-runner'):
                component=paths._open_root_controlled_path('/var/lib/reader-workbench/'+name)
                try:
                    backup._dir(component,True)
                    if sorted(os.listdir(component))!=['.lock']:_fail()
                finally:os.close(component)
            body=(json.dumps({'version':1,'sequence':1,'generation':policy['generation'],'state':'PREPARING','previous':'0'*64,'evidence':policy_sha},sort_keys=True,separators=(',',':'))+'\n').encode('ascii')
            out=os.open('00000001.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory)
            try:
                view=memoryview(body)
                while view:
                    n=os.write(out,view)
                    if n<=0:_fail()
                    view=view[n:]
                backup._file(out,0o600);os.fsync(out)
            finally:os.close(out)
            os.fsync(directory)
            if (backup._id(backup._dir(directory,True))!=initial or backup._mount(directory,('ext4','xfs'))!=mount
                    or backup._id(backup._file(lock,0o600,True))!=lock_id or writer._policy()!=(policy,policy_sha)
                    or native._source_identity(source.require_reader_source_frozen())!=source_identity):_fail()
            return {'format':'reader-maintenance-genesis-created/1','generation':policy['generation'],'policySha256':policy_sha,'authorizationGranted':False}
        finally:os.close(lock)
    finally:os.close(directory)
