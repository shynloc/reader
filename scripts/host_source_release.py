"""Separately reviewed post-cutover source lock release. Never switches traffic."""
import base64
import fcntl
import hashlib
import json
import os
import re
import select
import signal
import stat
import time

import host_clone_pg_import as clone
import host_container_hba_control as hba_control
import host_cutover_release as cutover
import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_quarantine_approval as approval
import host_reader_source_freeze as freeze
import host_release_peer as peer
import host_writer_quarantine as writer
import host_media_quarantine as paths


def _fail():
    raise RuntimeError('source release refused; preserve all evidence')


def _cutover():
    policy,digest=cutover._release_policy()
    directory=paths._open_root_controlled_path('/var/lib/reader-workbench/cutover-release')
    try:
        backup._dir(directory,True)
        values=[]
        for name in ('00-intent.json','09-complete.json'):
            fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
            try:
                st=backup._file(fd,0o600,limit=8192);raw=backup._read(fd,st)
                if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat(name,dir_fd=directory,follow_symlinks=False))!=backup._content_id(st): _fail()
                values.append((json.loads(raw.decode('ascii'),object_pairs_hook=writer._unique),hashlib.sha256(raw).hexdigest()))
            finally: os.close(fd)
        intent,complete=values[0][0],values[1][0]
        if (intent.get('format')!='reader-clone-cutover-release-intent/1' or intent.get('policySha256')!=digest
                or intent.get('operationId')!=policy['operationId'] or intent.get('terminalSha256')!=policy['terminalSha256']
                or complete!={'format':'reader-clone-cutover-ready/1','policySha256':digest,'sourceLockRetained':True}): _fail()
        return policy,digest,values[1][1]
    finally: os.close(directory)


def _target(container_id,service,volume,destination):
    if type(container_id) is not str or not re.fullmatch(r'[a-f0-9]{64}',container_id): _fail()
    fmt='{{json .Id}}\t{{json .Image}}\t{{json .State.Running}}\t{{json .State.Health.Status}}\t{{json .Config.Labels}}\t{{json .Mounts}}\t{{json .NetworkSettings.Networks}}'
    parts=docker._exec(['container','inspect','--format',fmt,container_id]).rstrip('\n').split('\t')
    if len(parts)!=7: _fail()
    ident,image,running,health,labels,mounts,networks=[json.loads(part) for part in parts]
    if (ident!=container_id or type(image) is not str or not re.fullmatch(r'sha256:[a-f0-9]{64}',image)
            or running is not True or health!='healthy' or type(labels) is not dict
            or labels.get('com.docker.compose.service')!=service or type(labels.get('com.docker.compose.project')) is not str
            or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,62}',labels['com.docker.compose.project'])
            or type(mounts) is not list or type(networks) is not dict or not networks): _fail()
    found=[m for m in mounts if type(m) is dict and m.get('Destination')==destination]
    expected='/var/lib/docker/volumes/'+volume+'/_data'
    if (len(found)!=1 or found[0].get('Type')!='volume' or found[0].get('Name')!=volume
            or found[0].get('Source')!=expected or found[0].get('RW') is not True or os.path.realpath(expected)!=expected): _fail()
    network_ids=sorted(n.get('NetworkID') for n in networks.values() if type(n) is dict and type(n.get('NetworkID')) is str)
    if len(network_ids)!=len(networks) or any(not re.fullmatch(r'[a-f0-9]{64}',n) for n in network_ids): _fail()
    st=os.stat(expected,follow_symlinks=False)
    if not stat.S_ISDIR(st.st_mode): _fail()
    return {'containerId':ident,'image':image,'project':labels['com.docker.compose.project'],
            'networkIds':network_ids,'volumeDevice':str(st.st_dev),'volumeInode':str(st.st_ino)}


_HBA=(b'# reader-source-cutover-fence/1\n'
      b'local replication all reject\nlocal all reader trust\nlocal all all reject\n'
      b'host replication all 0.0.0.0/0 reject\nhost replication all ::/0 reject\n'
      b'host all all 0.0.0.0/0 reject\nhost all all ::/0 reject\n')


def _hba_snapshot(sp):
    pid,start,_,_=freeze._container(sp)
    if clone._query(sp['sourceContainerId'],'SHOW hba_file')!='/var/lib/postgresql/data/pg_hba.conf': _fail()
    root=paths._open_root_controlled_path('/var/lib/docker/volumes/'+sp['sourceVolumeName']+'/_data')
    try:
        fd=os.open('pg_hba.conf',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=root)
        try:
            st=os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or stat.S_IMODE(st.st_mode)!=0o600 or st.st_uid!=70 or st.st_gid!=70: _fail()
            data=hba_control._read(fd,st.st_size);attrs=hba_control._attrs(fd)
            inside=os.stat('/proc/%d/root/var/lib/postgresql/data/pg_hba.conf'%pid)
            if backup._content_id(st)!=backup._content_id(inside) or backup._content_id(st)!=backup._content_id(os.stat('pg_hba.conf',dir_fd=root,follow_symlinks=False)): _fail()
            return {'sha256':hashlib.sha256(data).hexdigest(),'device':str(st.st_dev),'inode':str(st.st_ino),'pid':pid,'startTicks':start,
                    'attributesSha256':hashlib.sha256(json.dumps({k:base64.b64encode(v).decode('ascii') for k,v in attrs.items()},sort_keys=True,separators=(',',':')).encode('ascii')).hexdigest()},data,attrs
        finally: os.close(fd)
    finally: os.close(root)


def _install_hba(sp,expected,journal):
    snapshot,old,attrs=_hba_snapshot(sp)
    if snapshot!=expected: _fail()
    journal.put('original.hba',old)
    journal.put('original-xattrs.json',(json.dumps({k:base64.b64encode(v).decode('ascii') for k,v in attrs.items()},sort_keys=True,separators=(',',':'))+'\n').encode('ascii'))
    root=paths._open_root_controlled_path('/var/lib/docker/volumes/'+sp['sourceVolumeName']+'/_data')
    try:
        fd=os.open('.reader-source-cutover-hba',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=root)
        try:
            os.fchown(fd,70,70);os.fchmod(fd,0o600)
            for name,value in attrs.items(): os.setxattr(fd,name,value)
            if hba_control._attrs(fd)!=attrs: _fail()
            view=memoryview(_HBA)
            while view:
                n=os.write(fd,view)
                if n<=0: _fail()
                view=view[n:]
            os.fsync(fd)
        finally:os.close(fd)
        if _hba_snapshot(sp)[0]!=expected: _fail()
        loaded=clone._query(sp['sourceContainerId'],'SELECT extract(epoch FROM pg_catalog.pg_conf_load_time())::text')
        os.replace('.reader-source-cutover-hba','pg_hba.conf',src_dir_fd=root,dst_dir_fd=root);os.fsync(root)
        current,body,current_attrs=_hba_snapshot(sp)
        if body!=_HBA or current_attrs!=attrs or current['pid']!=expected['pid'] or current['startTicks']!=expected['startTicks']: _fail()
        if clone._query(sp['sourceContainerId'],'SELECT pg_catalog.pg_reload_conf()')!='t': _fail()
        deadline=time.monotonic()+10
        while clone._query(sp['sourceContainerId'],'SELECT extract(epoch FROM pg_catalog.pg_conf_load_time())::text')==loaded:
            if time.monotonic()>=deadline: _fail()
            time.sleep(.05)
        if clone._query(sp['sourceContainerId'],'SELECT count(*) FROM pg_catalog.pg_hba_file_rules WHERE error IS NOT NULL')!='0': _fail()
        if _hba_snapshot(sp)[1]!=_HBA: _fail()
    finally:os.close(root)


def _drain(sp,source):
    cid=sp['sourceContainerId']; oldpid=source['liveBackendPid']
    if clone._query(cid,'SELECT count(*) FROM pg_catalog.pg_prepared_xacts')!='0': _fail()
    sql=("SELECT count(*) FROM (SELECT pg_catalog.pg_terminate_backend(pid) ok FROM pg_catalog.pg_stat_activity WHERE pid<>pg_catalog.pg_backend_pid() AND pid<>"+str(oldpid)+" AND backend_type IN ('client backend','walsender')) q WHERE NOT ok")
    if clone._query(cid,sql)!='0': _fail()
    check=("SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE pid<>pg_catalog.pg_backend_pid() AND pid<>"+str(oldpid)+" AND backend_type IN ('client backend','walsender')")
    if clone._query(cid,check)!='0' or clone._query(cid,'SELECT count(*) FROM pg_catalog.pg_prepared_xacts')!='0': _fail()
    if _hba_snapshot(sp)[1]!=_HBA: _fail()


def observe_candidate(web_id,pg_id,operator_confirmed):
    """Operator confirmation is an assertion, not a proxy traffic observation."""
    peer._host_namespace();backup._security_visibility()
    if operator_confirmed is not True or web_id==pg_id: _fail()
    cp,cp_sha,complete_sha=_cutover();source=freeze.require_reader_source_frozen()
    wp,writer_sha=writer._policy();sp,_=freeze._policy()
    if (wp['generation']!=cp['generation'] or writer_sha!=cp['writerPolicySha256']
            or source['generation']!=cp['sourceFreezeGeneration'] or sp['generation']!=source['generation']
            or sp['ownerPublicKeySha256']!=wp['ownerPublicKeySha256']): _fail()
    web=_target(web_id,'web',cp['mediaVolumeName'],'/app/var/media')
    pg=_target(pg_id,'postgres',cp['pgVolumeName'],'/var/lib/postgresql/data')
    if web['project']!=pg['project'] or not set(web['networkIds']).intersection(pg['networkIds']): _fail()
    # Pin the new cluster to the already reviewed fresh volume and DB identity.
    journal=clone._Journal()
    try:
        created=journal.read('created.json'); restored=journal.read('restored.json')
        if (created.get('initiallyEmpty') is not True or restored.get('restoreExitCode')!=0
                or created.get('identity')!=restored.get('identity')
                or pg['volumeDevice']!=created.get('volumeDevice') or pg['volumeInode']!=created.get('volumeInode')): _fail()
        identity=clone._identity(pg_id); expected=created['identity']
        if any(identity[k]!=expected[k] for k in ('databaseOid','systemIdentifier')): _fail()
    finally:journal.close()
    hba,_,_=_hba_snapshot(sp)
    stable={k:source[k] for k in ('generation','windowGeneration','sourceContainerId','databaseOid','systemIdentifier','snapshotId','freezeStartedAt','sourceDumpSha256','sourceDumpBytes','sourceLockSetSha256','holderPid','holderStartTicks','liveBackendPid','liveBackendStartEpochMicros')}
    again=freeze.require_reader_source_frozen()
    if any(again[k]!=v for k,v in stable.items()): _fail()
    policy={'format':'reader-source-release/1','generation':cp['generation'],'writerPolicySha256':writer_sha,
            'cutoverPolicySha256':cp_sha,'cutoverCompleteSha256':complete_sha,'source':stable,'web':web,'postgres':pg,
            'postgresIdentity':identity,'sourceHba':hba,'sourceFenceHbaSha256':hashlib.sha256(_HBA).hexdigest(),
            'operatorConfirmedTrafficOnTarget':True,'oldBusinessConnectionsWillBeTerminated':True}
    return {'format':'reader-source-release-candidate/1','policy':policy,'releaseAuthorized':False,
            'confirmationMeaning':'operator assertion; traffic routing is not independently observed'}


class _Journal(cutover._ReleaseJournal):
    def __init__(self):
        self.directory=paths._open_root_controlled_path('/var/lib/reader-workbench/source-release');self.lock=None
        try:
            self.identity=backup._id(backup._dir(self.directory,True));self.mount=backup._mount(self.directory,('ext4','xfs'))
            self.lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=self.directory)
            self.lock_id=backup._id(backup._file(self.lock,0o600,True));fcntl.flock(self.lock,fcntl.LOCK_EX|fcntl.LOCK_NB);self.check()
            if os.listdir(self.directory)!=['.lock']: _fail()
        except BaseException:self.close();raise
    def check(self):
        if (backup._id(backup._dir(self.directory,True))!=self.identity or backup._mount(self.directory,('ext4','xfs'))!=self.mount
                or backup._id(os.stat('/var/lib/reader-workbench/source-release',follow_symlinks=False))!=self.identity
                or backup._id(backup._file(self.lock,0o600,True))!=self.lock_id or backup._id(os.stat('.lock',dir_fd=self.directory,follow_symlinks=False))!=self.lock_id): _fail()
    def write(self,name,value):
        if name not in ('00-intent.json','01-hba-installed.json','02-drained.json','03-stop-sent.json','04-lock-absent.json','05-complete.json'): _fail()
        self.check();body=(json.dumps(value,sort_keys=True,separators=(',',':'))+'\n').encode('ascii')
        fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=self.directory)
        try:
            view=memoryview(body)
            while view:
                n=os.write(fd,view)
                if n<=0: _fail()
                view=view[n:]
            backup._file(fd,0o600,limit=8192);os.fsync(fd)
        finally: os.close(fd)
        os.fsync(self.directory);self.check()

    def put(self,name,body):
        if name not in ('original.hba','original-xattrs.json') or type(body) is not bytes or not 0<len(body)<=131072: _fail()
        self.check();fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=self.directory)
        try:
            view=memoryview(body)
            while view:
                n=os.write(fd,view)
                if n<=0:_fail()
                view=view[n:]
            backup._file(fd,0o600,limit=131072);os.fsync(fd)
        finally:os.close(fd)
        os.fsync(self.directory);self.check()


def execute():
    raw=approval._read_file('source-release.json',0o600,8192)
    policy=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    if type(policy) is not dict or policy.get('format')!='reader-source-release/1' or policy.get('operatorConfirmedTrafficOnTarget') is not True: _fail()
    web=policy.get('web');pg=policy.get('postgres')
    if type(web) is not dict or type(pg) is not dict: _fail()
    fresh=observe_candidate(web.get('containerId'),pg.get('containerId'),True)['policy']
    if fresh!=policy: _fail()
    wp,writer_sha=writer._policy();digest=hashlib.sha256(raw).hexdigest();source=policy['source']
    journal=_Journal();pidfd=None
    try:
        pidfd=os.pidfd_open(source['holderPid'],0)
        if str(peer._start_ticks(source['holderPid']))!=source['holderStartTicks'] or select.select([pidfd],[],[],0)[0]: _fail()
        approval.consume_host_approval('source-release',policy['generation'],writer_sha,digest,wp['ownerPublicKeySha256'])
        if approval._read_file('source-release.json',0o600,8192)!=raw or observe_candidate(web['containerId'],pg['containerId'],True)['policy']!=policy: _fail()
        journal.write('00-intent.json',{'format':'reader-source-release-intent/1','policySha256':digest,'holderPid':source['holderPid'],'holderStartTicks':source['holderStartTicks']})
        sp,_=freeze._policy()
        _install_hba(sp,policy['sourceHba'],journal)
        journal.write('01-hba-installed.json',{'policySha256':digest,'sourceFenceHbaSha256':policy['sourceFenceHbaSha256']})
        _drain(sp,source)
        current=freeze.require_reader_source_frozen()
        if any(current[k]!=v for k,v in source.items()): _fail()
        journal.write('02-drained.json',{'policySha256':digest})
        if str(peer._start_ticks(source['holderPid']))!=source['holderStartTicks'] or select.select([pidfd],[],[],0)[0]: _fail()
        signal.pidfd_send_signal(pidfd,signal.SIGTERM)
        journal.write('03-stop-sent.json',{'policySha256':digest})
        if not select.select([pidfd],[],[],30)[0]: _fail()
        sp,_=freeze._policy();freeze._container(sp)
        sql=("SELECT count(*)::text FROM pg_catalog.pg_stat_activity WHERE pid="+str(source['liveBackendPid'])+
             " AND (extract(epoch FROM backend_start)*1000000)::numeric(30,0)::text='"+source['liveBackendStartEpochMicros']+"'")
        if clone._query(source['sourceContainerId'],sql)!='0': _fail()
        journal.write('04-lock-absent.json',{'policySha256':digest,'backendPid':source['liveBackendPid']})
        journal.write('05-complete.json',{'format':'reader-source-release-complete/1','policySha256':digest,'sourceLockReleased':True,'oldWritersStarted':False,'trafficSwitchedByThisAction':False})
        return {'sourceLockReleased':True,'oldWritersStarted':False,'trafficSwitchedByThisAction':False}
    finally:
        if pidfd is not None: os.close(pidfd)
        journal.close()
