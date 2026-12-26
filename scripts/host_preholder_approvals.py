#!/usr/bin/python3 -I
"""Preserve expired, unconsumed pre-holder approvals; never change fences."""
import fcntl,hashlib,json,os,re,stat
import host_hba_backup as backup
import host_media_attestation as attest
import host_media_quarantine as paths
import host_quarantine_approval as approval
import host_reader_source_freeze as source
import host_production_authority as native
import host_release_peer as peer
import host_writer_quarantine as writer

def _fail():raise RuntimeError('Unused approval preservation unavailable or changed.')
def retire():
    peer._host_namespace();backup._security_visibility();policy,writer_sha=writer._policy();frozen=native._source_identity(source.require_reader_source_frozen())
    pub=approval._read_file('owner-key.der',0o644,44)
    if hashlib.sha256(pub).hexdigest()!=policy['ownerPublicKeySha256']:_fail()
    files=[('writers','writer-approval.json',policy['pgFencePolicySha256']),('postgres','postgres-approval.json',policy['pgFencePolicySha256']),('fence-holder','fence-holder-approval.json',policy['pgFencePolicySha256']),('network-fence','network-fence-approval.json',hashlib.sha256(approval._read_file('network-fence.json',0o600,4096)).hexdigest()),('media-fence','media-fence-approval.json',hashlib.sha256(approval._read_file('media-fence.json',0o600,8192)).hexdigest())]
    held=[]
    try:
        for name in ('maintenance-journal','fence-lifetime','network-fence','media-fence','pg-container-fence','production-runner'):
            d=paths._open_root_controlled_path('/var/lib/reader-workbench/'+name);held.append(d);backup._dir(d,True)
            lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=d);held.append(lock);backup._file(lock,0o600,True);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            if sorted(os.listdir(d))!=['.lock']:_fail()
        replay=approval._ReplayStore()
        try:
            records,_,_,_=replay.read_all(policy['ownerPublicKeySha256'])
            relevant={x[0] for x in files}
            if any(item.get('scope') in relevant for item in records):
                from host_retirement_window import verified_replay_prefix
                prefix=verified_replay_prefix(records,pub,policy['generation'])
                if any(item.get('scope') in relevant for item in records[prefix:]):_fail()
        finally:replay.close()
        directory=paths._open_root_controlled_path('/etc/reader-workbench');held.append(directory);prepared=[]
        for scope,name,pg_sha in files:
            fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
            try:
                st=os.fstat(fd)
                if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or stat.S_IMODE(st.st_mode)!=0o600 or st.st_nlink!=1 or not 0<st.st_size<=8192 or not backup._known_xattrs(fd):_fail()
                data=backup._read(fd,st);review=json.loads(data.decode('utf8'),object_pairs_hook=writer._unique)
                fields={'format','scope','generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256','nonce','issuedAtMs','expiresAtMs','signature'}
                if (type(review) is not dict or set(review)!=fields or review['format']!='reader-host-quarantine-review/1' or review['scope']!=scope
                        or review['generation']!=policy['generation'] or review['writerPolicySha256']!=writer_sha or review['pgPolicySha256']!=pg_sha
                        or review['ownerPublicKeySha256']!=policy['ownerPublicKeySha256'] or type(review['nonce']) is not str or not re.fullmatch(r'[a-f0-9]{64}',review['nonce'])
                        or type(review['issuedAtMs']) is not int or type(review['expiresAtMs']) is not int or not 0<review['expiresAtMs']-review['issuedAtMs']<=900000):_fail()
                approval._signature(approval._DOMAIN+approval._canonical({k:v for k,v in review.items() if k!='signature'}),attest._signature(review['signature']),pub)
                if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat(name,dir_fd=directory,follow_symlinks=False))!=backup._content_id(st):_fail()
                prepared.append((scope,name,st,review['nonce']))
            finally:os.close(fd)
        if writer._policy()!=(policy,writer_sha) or native._source_identity(source.require_reader_source_frozen())!=frozen:_fail()
        for scope,name,st,nonce in prepared:
            dest='retired-'+scope+'-'+nonce+'.json'
            os.link(name,dest,src_dir_fd=directory,dst_dir_fd=directory,follow_symlinks=False)
            linked=os.stat(dest,dir_fd=directory,follow_symlinks=False)
            if (linked.st_dev,linked.st_ino,linked.st_nlink)!=(st.st_dev,st.st_ino,2):_fail()
            os.fsync(directory);os.unlink(name,dir_fd=directory);os.fsync(directory)
            if os.stat(dest,dir_fd=directory,follow_symlinks=False).st_nlink!=1:_fail()
        if writer._policy()!=(policy,writer_sha) or native._source_identity(source.require_reader_source_frozen())!=frozen:_fail()
        return {'format':'reader-preholder-approvals-retired/1','count':len(prepared),'authorizationGranted':False}
    finally:
        for fd in reversed(held):os.close(fd)
