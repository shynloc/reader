#!/usr/bin/python3 -I
"""Non-secret post-clone observations; creates no policy or authority."""
import hashlib,ipaddress,json,os,re,stat,subprocess
import host_clone_pg_import as clone
import host_docker_runner_binding as docker
import host_fresh_media_volume as fresh
import host_hba_backup as backup
import host_quarantine_approval as approval
import host_reader_source_freeze as source
import host_release_peer as peer
import host_writer_quarantine as writer

def _fail(): raise RuntimeError('Post-clone facts unavailable or changed.')

def observe():
    peer._host_namespace();backup._security_visibility()
    request=json.loads(approval._read_file('postclone-observe-request.json',0o600,8192).decode('utf8'),object_pairs_hook=writer._unique)
    if type(request) is not dict or set(request)!={'format','runnerIPv4'} or request['format']!='reader-postclone-observation-request/1' or type(request['runnerIPv4']) is not str: _fail()
    try: address=ipaddress.IPv4Address(request['runnerIPv4'])
    except ValueError:_fail()
    if str(address)!=request['runnerIPv4'] or address.is_loopback or address.is_link_local or address.is_multicast or address.is_unspecified: _fail()
    policy,pg_sha=clone._policy();frozen=clone._source_freeze(policy)
    raw=approval._read_file('production-runner.json',0o600,8192);config=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    if (type(config) is not dict or config.get('format')!='reader-production-runner/4' or config.get('generation')!=policy['generation']
            or hashlib.sha256(raw).hexdigest()!=policy['runnerPolicySha256'] or config.get('networkName')!=policy['networkName']): _fail()
    journal=clone._Journal()
    try:
        if sorted(os.listdir(journal.directory))!=['.lock','create-intent.json','created.json','restore-intent.json','restored.json']: _fail()
        _,created=clone._created(policy,pg_sha,journal);pending=journal.read('restore-intent.json');restored=journal.read('restored.json')
        if (type(pending) is not dict or pending.get('format')!='reader-fresh-pg-restore-intent/1' or pending.get('policySha256')!=pg_sha
                or pending.get('sourceDumpSha256')!=policy['sourceDumpSha256'] or pending.get('sourceDumpBytes')!=policy['sourceDumpBytes']
                or pending.get('createSha256')!=hashlib.sha256(clone._canonical(created)).hexdigest()
                or type(restored) is not dict or restored.get('format')!='reader-fresh-pg-restored/1' or restored.get('restoreExitCode')!=0
                or restored.get('intentSha256')!=hashlib.sha256(clone._canonical(pending)).hexdigest()
                or restored.get('containerId')!=created['containerId'] or restored.get('identity')!=created['identity']): _fail()
        clone._approval(policy,pg_sha,'pg-import',pending['reviewNonce'],pending['reviewSha256']);clone._reader_relations(created['containerId'])
        pg_id=created['containerId'];identity=clone._identity(pg_id)
        obj=json.loads(docker._exec(['container','inspect','--format','{{json .}}',pg_id]),object_pairs_hook=writer._unique)
        run=json.loads(docker._exec(['container','inspect','--format','{{json .}}',config['runnerId']]),object_pairs_hook=writer._unique)
        if (obj.get('Id')!=pg_id or obj.get('Image')!=policy['imageId'] or obj.get('State',{}).get('Running') is not True
                or run.get('Id')!=config['runnerId'] or run.get('Image')!=config['runnerImage'] or run.get('Name')!='/'+config['runnerName']
                or run.get('State',{}).get('Running') is not False or run.get('Config',{}).get('User') not in ('100:101','nextjs')
                or run.get('HostConfig',{}).get('NetworkMode')!=policy['networkName']): _fail()
        configured=run.get('NetworkSettings',{}).get('Networks',{}).get(policy['networkName'],{}).get('IPAMConfig')
        if type(configured) is not dict or configured.get('IPv4Address')!=request['runnerIPv4']: _fail()
        pid=obj.get('State',{}).get('Pid')
        if type(pid) is not int or pid<=1: _fail()
        security=json.loads(docker._exec(['info','--format','{{json .SecurityOptions}}']),object_pairs_hook=writer._unique)
        if type(security) is not list or any('userns' in str(x).lower() or 'rootless' in str(x).lower() for x in security): _fail()
        net=json.loads(docker._exec(['network','inspect','--format','{{json .}}',policy['networkName']]),object_pairs_hook=writer._unique)
        if net.get('Id')!=policy['networkId'] or net.get('Internal') is not True or net.get('Driver')!='bridge': _fail()
        configs=net.get('IPAM',{}).get('Config'); networks=[]
        if type(configs) is not list: _fail()
        for item in configs:
            if type(item) is dict and type(item.get('Subnet')) is str:
                try: networks.append(ipaddress.ip_network(item['Subnet'],strict=True))
                except ValueError:_fail()
        if not any(address in n and address not in (n.network_address,n.broadcast_address) for n in networks if n.version==4): _fail()
        active=net.get('Containers') or {}
        if type(active) is not dict or any(value.get('IPv4Address','').split('/')[0]==request['runnerIPv4'] for value in active.values() if type(value) is dict): _fail()
        pg_net=obj.get('NetworkSettings',{}).get('Networks',{}).get(policy['networkName'],{});pg_ip=pg_net.get('IPAddress')
        if type(pg_ip) is not str or pg_ip==request['runnerIPv4'] or not any(ipaddress.IPv4Address(pg_ip) in n for n in networks if n.version==4): _fail()
        iface=(net.get('Options') or {}).get('com.docker.network.bridge.name') or 'br-'+policy['networkId'][:12]
        if type(iface) is not str or not re.fullmatch(r'[A-Za-z0-9_.-]{1,15}',iface) or not os.path.exists('/sys/class/net/'+iface): _fail()
        hba='/var/lib/docker/volumes/'+policy['volumeName']+'/_data/pg_hba.conf';fd=os.open(hba,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK)
        try:
            before=os.fstat(fd);inside=os.stat('/proc/%d/root/var/lib/postgresql/data/pg_hba.conf'%pid)
            if not stat.S_ISREG(before.st_mode) or before.st_nlink!=1 or stat.S_IMODE(before.st_mode)!=0o600 or not 0<before.st_size<=1048576 or (before.st_dev,before.st_ino)!=(inside.st_dev,inside.st_ino): _fail()
            body=backup._read(fd,before)
            if backup._content_id(os.fstat(fd))!=backup._content_id(before): _fail()
        finally:os.close(fd)
        mpolicy,msha=fresh._policy();mj=fresh._Journal()
        try:
            if sorted(os.listdir(mj.directory))!=['.lock','created.json','intent.json']: _fail()
            mi=mj.read('intent.json');mc=mj.read('created.json');fresh._approved_review(mpolicy,msha,mi['reviewNonce'],mi['reviewSha256'])
            if mpolicy['volumeName']!=config['mediaVolume'] or mc.get('intentSha256')!=hashlib.sha256(fresh._canonical(mi)).hexdigest() or mc.get('initiallyEmpty') is not True: _fail()
            media_path=fresh._volume(mpolicy['volumeName'],mi['volumeNonce']);media=os.stat(media_path,follow_symlinks=False)
            if str(media.st_dev)!=mc['mediaDevice'] or str(media.st_ino)!=mc['mediaInode'] or (media.st_uid,media.st_gid,stat.S_IMODE(media.st_mode))!=(100,101,0o700): _fail()
        finally:mj.close()
        ids=docker._exec(['ps','--all','--quiet','--no-trunc']).splitlines();matches=[]
        for container_id in ids:
            if not re.fullmatch(r'[a-f0-9]{64}',container_id): _fail()
            other=json.loads(docker._exec(['container','inspect','--format','{{json .}}',container_id]),object_pairs_hook=writer._unique)
            ports=other.get('HostConfig',{}).get('PortBindings',{});bindings=ports.get('3000/tcp') if type(ports) is dict else None
            if type(bindings) is list and len(bindings)==1 and bindings[0].get('HostIp') in ('127.0.0.1','::1') and bindings[0].get('HostPort')=='5588':
                if other.get('State',{}).get('Running') is not False or other.get('HostConfig',{}).get('RestartPolicy',{}).get('Name')!='no': _fail()
                matches.append({'id':other['Id'],'image':other['Image'],'name':other['Name'].lstrip('/')})
        if len(matches)!=1: _fail()
        writer._binary('/usr/bin/systemctl')
        unit=subprocess.run(['/usr/bin/systemctl','show','--property=LoadState','--value','docker.service'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env={'PATH':'/usr/bin:/bin','LANG':'C','LC_ALL':'C'},timeout=10,check=False)
        if unit.returncode!=0 or unit.stdout.strip()!=b'loaded': _fail()
        if clone._source_freeze(policy)!=frozen or source.require_reader_source_frozen()['generation']!=policy['generation']: _fail()
        journal.check()
        return {'format':'reader-postclone-observation/1','generation':policy['generation'],'authorizationGranted':False,
          'facts':{'postgres':{'containerId':pg_id,'imageId':policy['imageId'],'volumeName':policy['volumeName'],'serverPid':pid,
             'serverStartTicks':str(peer._start_ticks(pid)),'pidNamespace':os.readlink('/proc/%d/ns/pid'%pid),'mountNamespace':os.readlink('/proc/%d/ns/mnt'%pid),
             'hbaSha256':hashlib.sha256(body).hexdigest(),'hbaUid':before.st_uid,'hbaGid':before.st_gid,'hbaMode':stat.S_IMODE(before.st_mode),
             'systemIdentifier':identity['systemIdentifier'],'databaseOid':identity['databaseOid'],'runnerIPv4':request['runnerIPv4']},
           'binding':{'networkId':policy['networkId'],'runnerIPv4':request['runnerIPv4'],'hostUid':100,'hostGid':101},
           'media':{'mediaPath':media_path,'mediaDevice':str(media.st_dev),'mediaInode':str(media.st_ino),'mediaUid':media.st_uid,'mediaGid':media.st_gid},
           'network':{'postgresIPv4':pg_ip,'runnerIngressInterface':iface,'bootProtectedUnits':['docker.service'],'postgresUnit':None,'containerRuntimeUnit':'docker.service'},
           'writers':{'services':[],'containers':matches}}}
    finally:journal.close()
