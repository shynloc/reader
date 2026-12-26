#!/usr/bin/python3 -I
"""Version-4 reproducible identities for the reviewed local clone topology.

Only fixed root-provisioned policies select objects. No caller-supplied paths,
Docker commands or adapters are accepted. Digests describe the bounded fields
below, not the whole host. The internal bridge's planned membership is fixed to
the reviewed PG and runner; currently attached members are checked as a subset,
then checked again once the runner connects.
"""
import hashlib
import io
import json
import os
import re
import selectors
import stat
import subprocess
import tarfile
import time

import host_clone_pg_import as clone
import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_media_quarantine as media
import host_production_runner as runner
import host_quarantine_approval as approval
import host_writer_quarantine as writer


class CloneIdentityError(RuntimeError): pass
def _fail(): raise CloneIdentityError('Reviewed clone identity unavailable or changed.')


def _canonical(value):
    return json.dumps(value,sort_keys=True,separators=(',', ':'),ensure_ascii=True).encode('ascii')


def _digest(domain,value):
    return hashlib.sha256(domain + _canonical(value)).hexdigest()


def _volume(name):
    item=json.loads(docker._exec(['volume','inspect','--format','{{json .}}',name]),object_pairs_hook=writer._unique)
    path='/var/lib/docker/volumes/'+name+'/_data'
    if (type(item) is not dict or item.get('Name')!=name or item.get('Driver')!='local'
            or item.get('Scope')!='local' or item.get('Mountpoint')!=path or item.get('Options') not in (None,{})
            or os.path.realpath(path)!=path): _fail()
    fd=media._open_root_controlled_path(path)
    try:
        st=os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or not backup._known_xattrs(fd): _fail()
        backup._mount(fd,('ext4','xfs'))
        fields={'format':'reader-clone-volume-identity/1','name':name,'driver':'local','scope':'local',
                'device':str(st.st_dev),'inode':str(st.st_ino)}
        if backup._id(os.stat(path,follow_symlinks=False))!=backup._id(st): _fail()
        return _digest(b'reader-workbench:clone-volume-identity:v1\0',fields)
    finally: os.close(fd)


def _runner_config(config, running):
    # Existing fixed verifier rejects unexpected mounts, capabilities, env and
    # permissions before their normalized representation is hashed.
    runner._container(config,running)
    raw=docker._exec(['container','inspect','--format','{{json .}}',config['runnerId']])
    item=json.loads(raw,object_pairs_hook=writer._unique)
    cfg=item.get('Config',{}); host=item.get('HostConfig',{}); mounts=item.get('Mounts')
    if type(cfg) is not dict or type(host) is not dict or type(mounts) is not list: _fail()
    normalized=[]
    for entry in mounts:
        if type(entry) is not dict: _fail()
        normalized.append({'type':entry.get('Type'),'name':entry.get('Name') if entry.get('Type')=='volume' else entry.get('Source'),
                           'destination':entry.get('Destination'),'readWrite':entry.get('RW')})
    normalized.sort(key=lambda entry:entry['destination'])
    fields={'format':'reader-clone-runner-config/1','id':item.get('Id'),'name':item.get('Name'),'image':item.get('Image'),
            'user':cfg.get('User'),'entrypoint':cfg.get('Entrypoint'),'command':cfg.get('Cmd'),'environment':cfg.get('Env'),
            'readonlyRoot':host.get('ReadonlyRootfs'),'privileged':host.get('Privileged'),'network':host.get('NetworkMode'),
            'pidMode':host.get('PidMode'),'ipcMode':host.get('IpcMode'),'capDrop':host.get('CapDrop'),
            'capAdd':host.get('CapAdd'),'securityOptions':host.get('SecurityOpt'),'restart':host.get('RestartPolicy',{}).get('Name'),
            'openStdin':cfg.get('OpenStdin'),'stdinOnce':cfg.get('StdinOnce'),'tty':cfg.get('Tty'),'mounts':normalized}
    runner._container(config,running)
    return _digest(b'reader-workbench:clone-runner-config:v1\0',fields)


def _network(config, pg, clone_policy, running):
    raw=approval._read_file('runner-binding.json',0o600,4096)
    expected=docker._policy(json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique))
    wp,_=writer._policy()
    if (hashlib.sha256(raw).hexdigest()!=wp['runnerPolicySha256'] or expected['runnerId']!=config['runnerId']
            or expected['postgresId']!=pg['containerId'] or expected['networkId']!=clone_policy['networkId']
            or expected['networkName']!=config['networkName']): _fail()
    obj=json.loads(docker._exec(['network','inspect','--format','{{json .}}',expected['networkId']]),object_pairs_hook=writer._unique)
    members=obj.get('Containers') if type(obj) is dict else None
    if (obj.get('Id')!=expected['networkId'] or obj.get('Name')!=expected['networkName'] or obj.get('Driver')!='bridge'
            or obj.get('Internal') is not True or type(members) is not dict or pg['containerId'] not in members
            or not set(members).issubset({pg['containerId'],config['runnerId']})
            or running and set(members)!={pg['containerId'],config['runnerId']}): _fail()
    if config['runnerId'] in members:
        address=members[config['runnerId']].get('IPv4Address','').split('/')[0]
        if address!=expected['runnerIPv4']: _fail()
    fields={'format':'reader-clone-network-membership/1','networkId':expected['networkId'],'networkName':expected['networkName'],
            'driver':'bridge','internal':True,'postgresId':pg['containerId'],'runnerId':config['runnerId'],'runnerIPv4':expected['runnerIPv4']}
    return _digest(b'reader-workbench:clone-network-membership:v1\0',fields)


def _bundle(config, running):
    """Hash the exact manifest copied from the reviewed stopped container."""
    runner._container(config,running); docker._socket()
    command=['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null',
             'container','cp',config['runnerId']+':/app/release/manifest.json','-']
    proc=subprocess.Popen(command,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                          env={'PATH':'/usr/bin:/bin','DOCKER_CONFIG':'/dev/null','LANG':'C','LC_ALL':'C'},bufsize=0)
    selector=selectors.DefaultSelector(); chunks=[]; size=0; deadline=time.monotonic()+30
    try:
        selector.register(proc.stdout,selectors.EVENT_READ)
        while selector.get_map():
            if time.monotonic()>=deadline: _fail()
            for key,_ in selector.select(1):
                chunk=os.read(key.fd,65536)
                if not chunk: selector.unregister(key.fileobj); continue
                size+=len(chunk)
                if size>2*1024*1024: _fail()
                chunks.append(chunk)
        if proc.wait(timeout=5)!=0: _fail()
        with tarfile.open(fileobj=io.BytesIO(b''.join(chunks)),mode='r:*') as archive:
            entries=archive.getmembers()
            if len(entries)!=1 or entries[0].name not in ('manifest.json','./manifest.json') or not entries[0].isfile() or not 0<entries[0].size<=1024*1024: _fail()
            file=archive.extractfile(entries[0])
            if file is None: _fail()
            body=file.read(1024*1024+1)
            if len(body)!=entries[0].size: _fail()
        manifest=json.loads(body.decode('utf8'),object_pairs_hook=writer._unique)
        if type(manifest) is not dict or manifest.get('format')!='reader-private-release-bundle/1': _fail()
        runner._container(config,running)
        return hashlib.sha256(body).hexdigest()
    finally:
        selector.close()
        if proc.poll() is None:
            proc.kill(); proc.wait()
        if proc.stdout: proc.stdout.close()


def observe_clone_identities():
    """Compute identities for review or compare against a signed v4 profile."""
    import host_fresh_media_volume as fresh_media
    config,policy_sha,_,_=runner._config(); pg=clone.require_completed_reader_clone(); observed_media=fresh_media.require_fresh_media_volume()
    clone_policy,_=clone._policy(); current=clone._runner_policy(clone_policy)
    if (current!=config or pg['runnerPolicySha256']!=policy_sha or observed_media['runnerPolicySha256']!=policy_sha
            or pg['generation']!=config['generation'] or observed_media['generation']!=config['generation']): _fail()
    running=observed_media['reviewedRunnerRunning']
    if type(running) is not bool: _fail()
    facts={'pgVolumeIdentitySha256':_volume(pg['volumeName']), 'mediaVolumeIdentitySha256':_volume(observed_media['volumeName']),
           'stateVolumeIdentitySha256':_volume(config['stateVolume']), 'runnerConfigSha256':_runner_config(config,running),
           'networkMembershipSha256':_network(config,pg,clone_policy,running),'bundleSha256':_bundle(config,running)}
    if runner._config()[1]!=policy_sha: _fail()
    return facts
