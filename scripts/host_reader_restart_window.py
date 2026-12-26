#!/usr/bin/python3 -I
"""Owner-reviewed pre-freeze stop and restart suppression for one old web.

No service is removed or automatically restored. A durable intent precedes
Docker mutation. Restoration is restricted to before source
freeze/traffic cutover and requires a separate one-use Owner decision.
"""
import fcntl,hashlib,json,os,re,stat
import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_media_quarantine as paths
import host_quarantine_approval as approval
import host_reader_source_freeze as freeze
import host_release_peer as peer
import host_writer_quarantine as writer

def _fail():raise RuntimeError('Reader restart window unavailable; preserve journal.')
def _canonical(value):return (json.dumps(value,sort_keys=True,separators=(',',':'))+'\n').encode('ascii')

def _inspect(expected_running):
    policy,_=freeze._policy();ids=docker._exec(['ps','--all','--quiet','--no-trunc']).splitlines();matches=[]
    for ident in ids:
        if not re.fullmatch(r'[a-f0-9]{64}',ident): _fail()
        obj=json.loads(docker._exec(['container','inspect','--format','{{json .}}',ident]),object_pairs_hook=writer._unique)
        ports=obj.get('HostConfig',{}).get('PortBindings',{});entry=ports.get('3000/tcp') if type(ports) is dict else None
        if type(entry) is not list or len(entry)!=1 or entry[0].get('HostIp') not in ('127.0.0.1','::1') or entry[0].get('HostPort')!='5588':continue
        if obj.get('Id')!=ident or obj.get('State',{}).get('Running') is not expected_running: _fail()
        rp=obj.get('HostConfig',{}).get('RestartPolicy');nets=obj.get('NetworkSettings',{}).get('Networks')
        if (type(rp) is not dict or set(rp)!={'Name','MaximumRetryCount'} or rp['Name'] not in ('no','always','unless-stopped','on-failure')
                or type(rp['MaximumRetryCount']) is not int or not 0<=rp['MaximumRetryCount']<=100000
                or rp['Name']!='on-failure' and rp['MaximumRetryCount']!=0 or type(nets) is not dict): _fail()
        pg=json.loads(docker._exec(['container','inspect','--format','{{json .}}',policy['sourceContainerId']]),object_pairs_hook=writer._unique)
        if pg.get('Id')!=policy['sourceContainerId'] or pg.get('State',{}).get('Running') is not True or expected_running and not set(nets).intersection(pg.get('NetworkSettings',{}).get('Networks',{})): _fail()
        matches.append({'id':ident,'name':obj.get('Name','').lstrip('/'),'image':obj.get('Image'),'restart':rp})
    if len(matches)!=1 or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}',matches[0]['name']) or not re.fullmatch(r'sha256:[a-f0-9]{64}',matches[0]['image']): _fail()
    return policy,matches[0]

def observe():
    peer._host_namespace();backup._security_visibility();policy,web=_inspect(True)
    value={'format':'reader-restart-window-policy/1','generation':policy['generation'],'ownerPublicKeySha256':policy['ownerPublicKeySha256'],'sourceContainerId':policy['sourceContainerId'],'web':web}
    return {'format':'reader-restart-window-candidate/1','policy':value,'authorizationGranted':False}

class _Journal:
    def __init__(self):
        self.directory=paths._open_root_controlled_path('/var/lib/reader-workbench/reader-restart-window')
        try:
            self.ident=backup._id(backup._dir(self.directory,True));self.mount=backup._mount(self.directory,('ext4','xfs'))
            self.lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=self.directory);self.lock_id=backup._id(backup._file(self.lock,0o600,True))
            fcntl.flock(self.lock,fcntl.LOCK_EX|fcntl.LOCK_NB);self.check()
        except BaseException:
            if hasattr(self,'lock'):os.close(self.lock)
            os.close(self.directory);raise
    def check(self):
        if (backup._id(backup._dir(self.directory,True))!=self.ident or backup._mount(self.directory,('ext4','xfs'))!=self.mount
                or backup._id(os.stat('/var/lib/reader-workbench/reader-restart-window',follow_symlinks=False))!=self.ident
                or backup._id(backup._file(self.lock,0o600,True))!=self.lock_id or backup._id(os.stat('.lock',dir_fd=self.directory,follow_symlinks=False))!=self.lock_id):_fail()
    def write(self,name,value):
        if name not in ('intent.json','held.json','restore-intent.json','restored.json'):_fail()
        self.check();body=_canonical(value);fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=self.directory)
        try:
            v=memoryview(body)
            while v:
                n=os.write(fd,v)
                if n<=0:_fail()
                v=v[n:]
            os.fsync(fd)
        finally:os.close(fd)
        os.fsync(self.directory);self.check()
    def read(self,name):
        self.check();fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=self.directory)
        try:
            st=backup._file(fd,0o600,limit=8192);raw=backup._read(fd,st)
            if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat(name,dir_fd=self.directory,follow_symlinks=False))!=backup._content_id(st):_fail()
            value=json.loads(raw.decode('ascii'),object_pairs_hook=writer._unique)
            if raw!=_canonical(value):_fail()
            return value
        finally:os.close(fd)
    def close(self):os.close(self.lock);os.close(self.directory)

def _policy():
    raw=approval._read_file('restart-window.json',0o600,8192);value=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    if type(value) is not dict or set(value)!={'format','generation','ownerPublicKeySha256','sourceContainerId','web'} or value['format']!='reader-restart-window-policy/1':_fail()
    source,_=freeze._policy()
    if any(value.get(k)!=source[k] for k in ('generation','ownerPublicKeySha256','sourceContainerId')):_fail()
    return value,hashlib.sha256(raw).hexdigest()

def hold():
    peer._host_namespace();backup._security_visibility();policy,digest=_policy();journal=_Journal()
    try:
        if sorted(os.listdir(journal.directory))!=['.lock']:_fail()
        source,web=_inspect(True)
        if web!=policy['web'] or source['generation']!=policy['generation']:_fail()
        approval.consume_host_approval('restart-window',policy['generation'],digest,digest,policy['ownerPublicKeySha256'])
        if _policy()!=(policy,digest) or _inspect(True)[1]!=web:_fail()
        journal.write('intent.json',{'format':'reader-restart-window-intent/1','policySha256':digest,'web':web})
        docker._exec(['container','update','--restart=no',web['id']])
        current=_inspect(True)[1]
        if any(current[k]!=web[k] for k in ('id','name','image')) or current['restart']!={'Name':'no','MaximumRetryCount':0}:_fail()
        docker._exec(['container','stop','--time','30',web['id']])
        current=_inspect(False)[1]
        if any(current[k]!=web[k] for k in ('id','name','image')) or current['restart']!={'Name':'no','MaximumRetryCount':0}:_fail()
        journal.write('held.json',{'format':'reader-restart-window-held/1','policySha256':digest,'webId':web['id']})
        return {'format':'reader-restart-window-held/1','webId':web['id'],'webStopped':True,'oldRestartPolicyRecorded':True,'automaticRestore':False}
    finally:journal.close()

def restore():
    peer._host_namespace();backup._security_visibility();policy,digest=_policy();journal=_Journal();opened=[]
    try:
        if sorted(os.listdir(journal.directory))!=['.lock','held.json','intent.json']:_fail()
        if journal.read('intent.json')!={'format':'reader-restart-window-intent/1','policySha256':digest,'web':policy['web']} or journal.read('held.json')!={'format':'reader-restart-window-held/1','policySha256':digest,'webId':policy['web']['id']}:_fail()
        # Only an untouched, unlocked source and untouched traffic handoff may
        # restore automatically; any later state requires independent recovery.
        directory=paths._open_root_controlled_path('/var/lib/reader-workbench/reader-clone-input');opened.append(directory);backup._dir(directory,True)
        lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory);opened.append(lock);backup._file(lock,0o600,True);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if sorted(os.listdir(directory))!=['.lock']:_fail()
        parent=paths._open_root_controlled_path('/var/lib/reader-workbench');opened.append(parent);backup._dir(parent)
        try:os.stat('traffic-switch',dir_fd=parent,follow_symlinks=False)
        except FileNotFoundError:pass
        else:_fail()
        _,web=_inspect(False)
        if any(web[k]!=policy['web'][k] for k in ('id','name','image')) or web['restart']!={'Name':'no','MaximumRetryCount':0}:_fail()
        approval.consume_host_approval('restart-restore',policy['generation'],digest,digest,policy['ownerPublicKeySha256'])
        journal.write('restore-intent.json',{'format':'reader-restart-restore-intent/1','policySha256':digest,'webId':web['id']})
        rp=policy['web']['restart'];argument=rp['Name']+(':'+str(rp['MaximumRetryCount']) if rp['Name']=='on-failure' and rp['MaximumRetryCount'] else '')
        docker._exec(['container','update','--restart='+argument,web['id']]);after=_inspect(False)[1]
        if after!=policy['web']:_fail()
        docker._exec(['container','start',web['id']]);after=_inspect(True)[1]
        if after!=policy['web']:_fail()
        journal.write('restored.json',{'format':'reader-restart-restored/1','policySha256':digest,'webId':web['id']})
        return {'format':'reader-restart-restored/1','webId':web['id'],'automaticRestart':False}
    finally:
        for fd in reversed(opened):os.close(fd)
        journal.close()
