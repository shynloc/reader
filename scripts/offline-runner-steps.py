#!/usr/bin/python3
"""Run the three fixed offline clone operations against one reviewed runner.

The original Reader source holder stays alive. This does not start the new
web service, change traffic, or send any password through arguments or logs.
Interrupted operations retain their intent and must not be blindly retried.
"""
import hashlib
import json
import os
import re
import secrets
import stat
import subprocess
import sys

ENV={'PATH':'/usr/bin:/bin','LANG':'C','LC_ALL':'C','DOCKER_CONFIG':'/dev/null'}
DOCKER='/usr/bin/docker'
ID=re.compile(r'[a-f0-9]{64}')
HASH=re.compile(r'[a-f0-9]{64}')

def fail(code):
    raise RuntimeError(code)

def require(value,code):
    if not value: fail(code)

def unique(pairs):
    result={}
    for key,value in pairs:
        require(key not in result,'duplicate_json_key');result[key]=value
    return result

def docker(args,data=None,timeout=60,limit=65536):
    options={'input':data} if data is not None else {'stdin':subprocess.DEVNULL}
    result=subprocess.run([DOCKER,'--host','unix:///var/run/docker.sock','--config','/dev/null',*args],env=ENV,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=timeout,check=False,**options)
    require(len(result.stdout)<=limit and len(result.stderr)<=limit,'runner_output_limit')
    if result.returncode!=0:
        for raw in (result.stdout,result.stderr):
            try:
                body=json.loads(raw.decode('utf8'),object_pairs_hook=unique)
                code=body.get('code');codes=body.get('blockingCodes',[])
                if body.get('ok') is False and type(code) is str and re.fullmatch(r'[a-z_]+',code) and type(codes) is list and all(type(x) is str and re.fullmatch(r'[a-z_]+',x) for x in codes):
                    return {'ok':False,'code':code,'blockingCodes':codes}
            except Exception: pass
        fail('runner_failed')
    return result.stdout

def regular(path,owner,group,mode,limit):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        before=os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and before.st_uid==owner and before.st_gid==group and stat.S_IMODE(before.st_mode)==mode and before.st_nlink==1 and 0<before.st_size<=limit,'unsafe_file')
        digest=hashlib.sha256();data=bytearray()
        while True:
            chunk=os.read(fd,65536)
            if not chunk: break
            digest.update(chunk)
            if limit<=1048576: data.extend(chunk)
        after=os.fstat(fd);linked=os.stat(path,follow_symlinks=False)
        require(all(getattr(before,key)==getattr(after,key)==getattr(linked,key) for key in ('st_dev','st_ino','st_size','st_mtime_ns','st_ctime_ns')),'file_changed')
        return bytes(data),digest.hexdigest()
    finally: os.close(fd)

def inspect(ident):
    require(type(ident) is str and ID.fullmatch(ident),'invalid_container_id')
    data=json.loads(docker(['inspect',ident]).decode('utf8'),object_pairs_hook=unique)
    require(type(data) is list and len(data)==1 and data[0].get('Id')==ident,'container_changed')
    return data[0]

def psql(ident):
    sql="SELECT json_build_object('systemIdentifier',(SELECT system_identifier::text FROM pg_control_system()),'databaseOid',(SELECT oid::text FROM pg_database WHERE datname=current_database()),'databaseName',current_database());"
    output=docker(['exec','--user','70:70',ident,'/usr/local/bin/psql','-X','-q','-t','-A','-v','ON_ERROR_STOP=1','-h','/var/run/postgresql','-U','reader','-d','reader','-c',sql])
    lines=[line for line in output.decode('utf8').splitlines() if line.strip()]
    require(len(lines)==1,'target_database_observation_failed')
    value=json.loads(lines[0],object_pairs_hook=unique)
    require(type(value) is dict and set(value)=={'systemIdentifier','databaseOid','databaseName'} and all(type(value[k]) is str and re.fullmatch(r'[1-9][0-9]{0,19}',value[k]) for k in ('systemIdentifier','databaseOid')) and value['databaseName']=='reader','target_database_observation_failed')
    return value

def write_new(directory,name,value):
    raw=(json.dumps(value,sort_keys=True,separators=(',',':'))+'\n').encode('utf8')
    fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory)
    try:
        view=memoryview(raw)
        while view:
            n=os.write(fd,view);require(n>0,'journal_write_failed');view=view[n:]
        os.fsync(fd)
    finally: os.close(fd)
    os.fsync(directory)

def main():
    require(os.geteuid()==0 and len(sys.argv)==2 and re.fullmatch(r'/root/reader-workbench-offline-[a-f0-9]{32}/runner-config\.json',sys.argv[1]),'invalid_arguments')
    stage=os.path.dirname(sys.argv[1]);suffix=os.path.basename(stage).removeprefix('reader-workbench-offline-')
    info=os.lstat(stage);require(stat.S_ISDIR(info.st_mode) and not stat.S_ISLNK(info.st_mode) and info.st_uid==0 and info.st_gid==0 and stat.S_IMODE(info.st_mode)==0o700,'unsafe_stage')
    config=json.loads(regular(sys.argv[1],0,0,0o600,16384)[0],object_pairs_hook=unique)
    keys={'format','runnerContainerId','runnerImageId','targetContainerId','targetImageId','sourceNetworkId','targetNetworkId','targetPGVolume','targetMediaVolume','targetStageVolume','sourceSha256'}
    require(type(config) is dict and set(config)==keys and config['format']=='reader-offline-runner-config/1','invalid_config')
    require(all(type(config[k]) is str and ID.fullmatch(config[k]) for k in ('runnerContainerId','targetContainerId','sourceNetworkId','targetNetworkId')) and all(type(config[k]) is str and re.fullmatch(r'sha256:[a-f0-9]{64}',config[k]) for k in ('runnerImageId','targetImageId')) and type(config['sourceSha256']) is str and HASH.fullmatch(config['sourceSha256']),'invalid_config')
    require(config['targetPGVolume']=='reader-offline-pg-'+suffix and config['targetMediaVolume']=='reader-offline-media-'+suffix and config['targetStageVolume']=='reader-offline-stage-'+suffix and config['sourceNetworkId']!=config['targetNetworkId'] and config['runnerContainerId']!=config['targetContainerId'],'invalid_config')
    ready=json.loads(regular(os.path.join(stage,'ready.json'),0,0,0o600,65536)[0],object_pairs_hook=unique)
    require(ready.get('format')=='reader-offline-source-ready/1' and type(ready.get('backendPid')) is int and ready['backendPid']>1 and type(ready.get('holderPid')) is int and ready['holderPid']>1 and type(ready.get('holderStartTicks')) is str and ready['holderStartTicks'].isdigit() and type(ready.get('systemIdentifier')) is str and re.fullmatch(r'[1-9][0-9]{0,19}',ready['systemIdentifier']) and type(ready.get('sourceContainerId')) is str and ID.fullmatch(ready['sourceContainerId']),'source_ready_invalid')
    with open('/proc/%d/stat'%ready['holderPid'],'rt',encoding='ascii') as stream: fields=stream.read(65537).rsplit(')',1)[1].strip().split()
    require(len(fields)>19 and fields[19]==ready['holderStartTicks'],'source_holder_changed')
    with open('/proc/%d/cmdline'%ready['holderPid'],'rb') as stream: command=stream.read(65537).split(b'\0')
    require(('/root/reader-workbench-offline-code-'+suffix+'/offline-reader-freeze.py').encode('ascii') in command and os.path.join(stage,'config.json').encode('ascii') in command,'source_holder_changed')
    source_file='/var/lib/reader-workbench/production-input/source.rwbfp'
    require(regular(source_file,100,101,0o600,1073774604)[1]==config['sourceSha256'],'source_package_changed')
    for path in ('/run/reader-workbench/production-secrets/master','/run/reader-workbench-offline-'+suffix+'/source-dsn','/run/reader-workbench-offline-'+suffix+'/target-dsn'):
        regular(path,100,101,0o600,30002)
    runner=inspect(config['runnerContainerId']);target=inspect(config['targetContainerId']);original=inspect(ready['sourceContainerId'])
    require(runner.get('Image')==config['runnerImageId'] and runner.get('State',{}).get('Running') is True and runner.get('Config',{}).get('User')=='100:101' and runner.get('HostConfig',{}).get('ReadonlyRootfs') is True and 'ALL' in (runner.get('HostConfig',{}).get('CapDrop') or []) and target.get('Image')==config['targetImageId'] and target.get('State',{}).get('Running') is True,'runner_identity_changed')
    require(original.get('Name')=='/reader-postgres-1' and original.get('Image')==ready.get('sourceImageId') and original.get('State',{}).get('Running') is True,'source_identity_changed')
    require({item.get('NetworkID') for item in target.get('NetworkSettings',{}).get('Networks',{}).values()}=={config['targetNetworkId']} and target.get('HostConfig',{}).get('PortBindings') in (None,{}),'target_network_changed')
    old=json.loads(docker(['inspect','reader-web-1']).decode('utf8'),object_pairs_hook=unique)
    require(type(old) is list and len(old)==1 and old[0].get('Name')=='/reader-web-1' and old[0].get('State',{}).get('Running') is False and old[0].get('HostConfig',{}).get('RestartPolicy',{}).get('Name')=='no','old_writer_not_stopped')
    networks={item.get('NetworkID') for item in runner.get('NetworkSettings',{}).get('Networks',{}).values()}
    require(networks=={config['sourceNetworkId'],config['targetNetworkId']},'runner_network_changed')
    mounts=runner.get('Mounts',[])
    expected=[('/input/source.rwbfp','bind',source_file,False),('/run/master','bind','/run/reader-workbench/production-secrets/master',False),('/run/source-dsn','bind','/run/reader-workbench-offline-'+suffix+'/source-dsn',False),('/run/target-dsn','bind','/run/reader-workbench-offline-'+suffix+'/target-dsn',False),('/stage','volume',config['targetStageVolume'],True),('/media','volume',config['targetMediaVolume'],True)]
    require(type(mounts) is list and len(mounts)==len(expected),'runner_mount_changed')
    for destination,kind,source,rw in expected:
        found=[item for item in mounts if item.get('Destination')==destination]
        require(len(found)==1 and found[0].get('Type')==kind and found[0].get('RW') is rw and found[0].get('Source' if kind=='bind' else 'Name')==source,'runner_mount_changed')
    target_mounts=[m for m in target.get('Mounts',[]) if m.get('Destination')=='/var/lib/postgresql/data']
    require(len(target_mounts)==1 and target_mounts[0].get('Type')=='volume' and target_mounts[0].get('Name')==config['targetPGVolume'] and target_mounts[0].get('RW') is True,'target_volume_changed')
    target_identity=psql(config['targetContainerId']);require(target_identity['systemIdentifier']!=ready['systemIdentifier'],'source_target_not_isolated')
    identity={'sourceSystemIdentifier':ready['systemIdentifier'],'targetSystemIdentifier':target_identity['systemIdentifier'],'targetDatabaseOid':target_identity['databaseOid'],'targetDatabaseName':target_identity['databaseName'],'targetNonce':secrets.token_hex(32),'sourceFreezeBackendPid':ready['backendPid']}
    request={'action':'mark','identity':identity,'sourcePath':'/input/source.rwbfp','sourceSha256':config['sourceSha256'],'stageParent':'/stage','mediaTarget':'/media'}
    stagefd=os.open(stage,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try: os.mkdir('runner-steps',0o700,dir_fd=stagefd);os.fsync(stagefd)
    finally: os.close(stagefd)
    journal=os.open(os.path.join(stage,'runner-steps'),os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        write_new(journal,'00-intent.json',{'format':'reader-offline-runner-intent/1','sourceContainerId':ready['sourceContainerId'],'sourceBackendPid':ready['backendPid'],'targetContainerId':config['targetContainerId'],'targetIdentity':target_identity,'runnerContainerId':config['runnerContainerId'],'sourceSha256':config['sourceSha256'],'targetNonce':identity['targetNonce']})
        for index,action in enumerate(('mark','prepare','restore'),1):
            request['action']=action
            result=docker(['exec','-i',config['runnerContainerId'],'/bin/sh','-c','exec node /app/release/scripts/offline-clone-restore.js 3</run/master 4</run/source-dsn 5</run/target-dsn'],json.dumps(request,separators=(',',':')).encode('utf8'),timeout=900)
            if type(result) is dict:
                write_new(journal,'%02d-%s-blocked.json'%(index,action),result);print(json.dumps(result,separators=(',',':')));return 1
            value=json.loads(result.decode('utf8'),object_pairs_hook=unique)
            require(type(value) is dict and value.get('ok') is True and value.get('action')==action,'runner_result_invalid')
            if action=='restore':
                require(type(value.get('databaseSha256')) is str and HASH.fullmatch(value['databaseSha256']) and type(value.get('protectedPublicSha256')) is str and HASH.fullmatch(value['protectedPublicSha256']) and type(value.get('media')) is dict and value['media'].get('files')==268 and value['media'].get('bytes')==25301 and type(value['media'].get('inventorySha256')) is str and HASH.fullmatch(value['media']['inventorySha256']),'restored_data_invalid')
            write_new(journal,'%02d-%s.json'%(index,action),value)
            if action=='restore':
                # The cutover controller consumes this exact root-only receipt.
                stagefd=os.open(stage,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
                try: write_new(stagefd,'restore-receipt.json',value)
                finally: os.close(stagefd)
                print(json.dumps({'ok':True,'action':'restore','mediaFiles':value['media']['files'],'mediaBytes':value['media']['bytes']},separators=(',',':')))
    finally: os.close(journal)
    return 0

if __name__=='__main__':
    try: sys.exit(main())
    except Exception as exc:
        code=str(exc) if re.fullmatch(r'[a-z_]+',str(exc)) else 'offline_runner_failed'
        sys.stderr.write(json.dumps({'ok':False,'code':code,'preserveState':True},separators=(',',':'))+'\n');sys.exit(1)
