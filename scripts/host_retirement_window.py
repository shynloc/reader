"""One-generation evidence collection. No fence removal or archive on import."""
import base64,fcntl,hashlib,json,os,re,stat,subprocess
import host_retirement_control as control
import host_retirement_manifest as manifest
import host_retirement_archive as archive
import host_hba_backup as backup
import host_media_quarantine as paths
import host_quarantine_approval as approval
import host_reader_source_freeze as freeze
import host_reader_restart_window as restart
import host_clone_pg_import as clone
import host_fresh_media_volume as fresh
import host_docker_runner_binding as docker
import host_container_hba_snapshot as pg_snapshot
import host_container_hba_control as pg_control
import host_network_quarantine as network
import host_retirement_nft as nft_validation
import host_retirement_media as retired_media
import host_production_runner as runner
import host_release_peer as peer
import host_writer_quarantine as writer

def fail():raise RuntimeError('Retirement evidence unavailable; keep the old generation intact.')
def sha(v):return hashlib.sha256(v).hexdigest()
def read_root_file(path,limit=1048576):
 parent=paths._open_root_controlled_path(os.path.dirname(path));name=os.path.basename(path)
 try:
  fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=parent)
  try:
   st=os.fstat(fd)
   if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or st.st_nlink!=1 or st.st_mode&0o022 or not 0<st.st_size<=limit or not backup._known_xattrs(fd):fail()
   data=backup._read(fd,st)
   if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat(name,dir_fd=parent,follow_symlinks=False))!=backup._content_id(st):fail()
   return data
  finally:os.close(fd)
 finally:os.close(parent)
def command(args,expected=0,limit=32768):
 result=subprocess.run(args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env={'PATH':'/usr/local/bin:/usr/bin:/bin','HOME':'/root','LANG':'C','LC_ALL':'C'},timeout=30,check=False)
 if result.returncode!=expected or len(result.stdout)>limit:fail()
 return result.stdout
def _stopped_clone(cp,cp_sha,journal,cfg):
 """Authenticate a stopped clone from immutable generation records and volume identity."""
 create=journal.read('create-intent.json');created=journal.read('created.json');pending=journal.read('restore-intent.json');restored=journal.read('restored.json')
 if (set(create)!={'format','policySha256','generation','volumeName','containerName','nonce','reviewNonce','reviewSha256'} or create['format']!='reader-fresh-pg-create-intent/1' or create['policySha256']!=cp_sha or create['generation']!=cp['generation'] or create['volumeName']!=cp['volumeName'] or create['containerName']!=cp['containerName'] or any(type(create[k]) is not str or not re.fullmatch(r'[a-f0-9]{64}',create[k]) for k in ('nonce','reviewNonce','reviewSha256'))):fail()
 if (set(created)!={'format','intentSha256','containerId','volumeDevice','volumeInode','identity','initiallyEmpty'} or created['format']!='reader-fresh-pg-created/1' or created['initiallyEmpty'] is not True or created['intentSha256']!=sha(clone._canonical(create)) or type(created['containerId']) is not str or not re.fullmatch(r'[a-f0-9]{64}',created['containerId'])):fail()
 if (set(pending)!={'format','policySha256','generation','createSha256','sourceDumpSha256','sourceDumpBytes','reviewNonce','reviewSha256'} or pending['format']!='reader-fresh-pg-restore-intent/1' or pending['policySha256']!=cp_sha or pending['generation']!=cp['generation'] or pending['createSha256']!=sha(clone._canonical(created)) or pending['sourceDumpSha256']!=cp['sourceDumpSha256'] or pending['sourceDumpBytes']!=cp['sourceDumpBytes'] or any(type(pending[k]) is not str or not re.fullmatch(r'[a-f0-9]{64}',pending[k]) for k in ('reviewNonce','reviewSha256'))):fail()
 if restored!={'format':'reader-fresh-pg-restored/1','intentSha256':sha(clone._canonical(pending)),'restoreExitCode':0,'containerId':created['containerId'],'identity':created['identity']}:fail()
 clone._approval(cp,cp_sha,'pg-provision',create['reviewNonce'],create['reviewSha256']);clone._approval(cp,cp_sha,'pg-import',pending['reviewNonce'],pending['reviewSha256'])
 path=clone._volume(cp,create['nonce']);st=os.stat(path,follow_symlinks=False)
 if not stat.S_ISDIR(st.st_mode) or str(st.st_dev)!=created['volumeDevice'] or str(st.st_ino)!=created['volumeInode']:fail()
 item=json.loads(docker._exec(['container','inspect','--format','{{json .}}',created['containerId']]),object_pairs_hook=writer._unique)
 if (type(item) is not dict or item.get('Id')!=created['containerId'] or item.get('Name')!='/'+cp['containerName'] or item.get('Image')!=cp['imageId'] or item.get('State',{}).get('Running') is not False or item.get('State',{}).get('Pid')!=0 or item.get('Config',{}).get('Labels')!={'reader.fresh-pg':create['nonce']} or item.get('HostConfig',{}).get('Privileged') is not False or item.get('HostConfig',{}).get('RestartPolicy',{}).get('Name')!='no' or item.get('HostConfig',{}).get('PortBindings') not in (None,{}) or type(item.get('Mounts')) is not list):fail()
 mounts=[x for x in item['Mounts'] if type(x) is dict and x.get('Destination')=='/var/lib/postgresql/data']
 if len(mounts)!=1 or mounts[0].get('Type')!='volume' or mounts[0].get('Name')!=cp['volumeName'] or mounts[0].get('Source')!=path or mounts[0].get('RW') is not True:fail()
 clone._volume_mounts(cp,{created['containerId']});clone._network(cp,{created['containerId'],cfg['runnerId']})
 return create,created,restored,item,path
def _live(expected_nginx):
 if type(expected_nginx) is not str or not re.fullmatch(r'[a-f0-9]{64}',expected_nginx):fail()
 # This narrowly scoped retirement is valid only before media fencing,
 # production runner execution, or either release operation has begun.
 for name in ('production-runner','runner-session','cutover-release','source-release'):
  directory=paths._open_root_controlled_path('/var/lib/reader-workbench/'+name)
  try:
   backup._dir(directory,True)
   if sorted(os.listdir(directory))!=['.lock']:fail()
  finally:os.close(directory)
 if os.path.lexists('/var/lib/reader-workbench/traffic-switch'):fail()
 if command(['/usr/bin/systemctl','show','reader-workbench-source-freeze.service','--property=ActiveState','--value']).strip()!=b'inactive' or command(['/usr/bin/systemctl','show','reader-workbench-source-freeze.service','--property=MainPID','--value']).strip()!=b'0' or os.path.lexists('/run/reader-workbench/source-freeze/control.sock'):fail()
 source_policy,_=freeze._policy();freeze._container(source_policy);wp,writer_sha=writer._policy();window,window_sha=restart._policy();_,oldweb=restart._inspect(True)
 if source_policy['generation']!=wp['generation'] or window['generation']!=wp['generation'] or oldweb!=window['web'] or wp['services'] or len(wp['containers'])!=1 or wp['containers'][0]['id']!=oldweb['id']:fail()
 origin=clone._identity(source_policy['sourceContainerId'])
 if origin['databaseOid']!=source_policy['databaseOid'] or origin['systemIdentifier']!=source_policy['systemIdentifier']:fail()
 receipt=json.loads(read_root_file('/var/lib/reader-workbench/reader-clone-input/source-freeze-receipt.json',16384),object_pairs_hook=writer._unique)
 if receipt.get('generation')!=wp['generation'] or receipt.get('sourceContainerId')!=source_policy['sourceContainerId'] or type(receipt.get('backendPid')) is not int or type(receipt.get('backendStartEpochMicros')) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}',receipt['backendStartEpochMicros']):fail()
 sql="SELECT count(*)::text FROM pg_catalog.pg_stat_activity WHERE pid="+str(receipt['backendPid'])+" AND (extract(epoch from backend_start)*1000000)::numeric(30,0)::text='"+receipt['backendStartEpochMicros']+"'"
 if clone._query(source_policy['sourceContainerId'],sql)!='0':fail()
 nginx=read_root_file('/etc/nginx/conf.d/reader.example.com.conf')
 if sha(nginx)!=expected_nginx or b'proxy_pass http://127.0.0.1:5588;' not in nginx or b'X-Reader-Cutover' in nginx:fail()
 health=json.loads(command(['/usr/bin/curl','--silent','--show-error','--noproxy','*','--max-time','8','--fail','http://127.0.0.1:5588/api/health']).decode('utf8'))
 if type(health) is not dict or health.get('ok') is not True:fail()
 command(['/usr/bin/curl','--silent','--show-error','--noproxy','*','--max-time','8','--fail','--resolve','reader.example.com:443:127.0.0.1','--output','/dev/null','https://reader.example.com/'])
 cfg,_,_,_=runner._config();state=json.loads(docker._exec(['container','inspect','--format','{{json .State}}',cfg['runnerId']]),object_pairs_hook=writer._unique)
 if state.get('Running') is not False or state.get('StartedAt') not in ('0001-01-01T00:00:00Z',''):fail()
 media_dir=paths._open_root_controlled_path('/var/lib/reader-workbench/media-fence')
 try:media_names=sorted(os.listdir(media_dir))
 finally:os.close(media_dir)
 if media_names==['.lock']:media_retained=None
 elif media_names==['.lock','intent.json']:
  _,runner_sha,_,_=runner._config();media_retained=retired_media.observe(wp,writer_sha,cfg,runner_sha)
 else:fail()
 cp,cp_sha=clone._policy();journal=clone._Journal()
 try:
  create=journal.read('create-intent.json');created=journal.read('created.json');restored=journal.read('restored.json')
  if cp['generation']!=wp['generation'] or created.get('initiallyEmpty') is not True or restored.get('restoreExitCode')!=0 or created.get('identity')!=restored.get('identity') or restored.get('containerId')!=created.get('containerId') or create.get('policySha256')!=cp_sha:fail()
  state=json.loads(docker._exec(['container','inspect','--format','{{json .State.Running}}',created['containerId']]))
  if state is True:
   clone_container=clone._container(cp,created['containerId'],create['nonce']);clone._volume_mounts(cp,{created['containerId']});clone._network(cp,{created['containerId'],cfg['runnerId']},{created['containerId']})
   if clone._identity(created['containerId'])!=created['identity']:fail()
   volume_path=clone._volume(cp,create['nonce']);volume_stat=os.stat(volume_path,follow_symlinks=False)
   if str(volume_stat.st_dev)!=created['volumeDevice'] or str(volume_stat.st_ino)!=created['volumeInode']:fail()
   clone_path=None
  elif state is False:create,created,restored,clone_container,clone_path=_stopped_clone(cp,cp_sha,journal,cfg)
  else:fail()
 finally:journal.close()
 pg,pg_sha,pg_writer_sha=pg_snapshot._policy();np,net_sha=network._policy()
 if pg_writer_sha!=writer_sha or wp['pgFencePolicySha256']!=pg_sha or np['postgresPolicySha256']!=pg_sha or pg['containerId']!=created['containerId'] or np['generation']!=wp['generation']:fail()
 if clone_path is None and clone_container['NetworkSettings']['Networks'][cp['networkName']]['IPAddress']!=np['postgresIPv4']:fail()
 if clone_path is not None and (pg['volumeName']!=cp['volumeName'] or pg['imageId']!=cp['imageId'] or type(created['identity']) is not dict or any(created['identity'].get(k)!=pg[k] for k in ('databaseOid','systemIdentifier'))):fail()
 def record(directory,name):return json.loads(read_root_file('/var/lib/reader-workbench/'+directory+'/'+name,16384).decode('ascii'),object_pairs_hook=writer._unique)
 rules_sha=sha(network._rules(np));ni=record('network-fence','intent.json');nd=record('network-fence','installed.json')
 if ni!={'format':'reader-host-network-fence-intent/1','generation':wp['generation'],'policySha256':net_sha,'writerPolicySha256':writer_sha,'nftRulesSha256':rules_sha,'postgresIPv4':np['postgresIPv4'],'runnerIPv4':np['runnerIPv4'],'runnerIngressInterface':np['runnerIngressInterface']} or nd!={'format':'reader-host-network-fence-installed/1','generation':wp['generation'],'policySha256':net_sha,'nftRulesSha256':rules_sha}:fail()
 digest=sha(pg_control._hba(pg));pi=record('pg-container-fence','intent.json');installed=record('pg-container-fence','installed.json');reloaded=record('pg-container-fence','reloaded.json');drained=record('pg-container-fence','drained.json')
 if pi!={'format':'reader-container-pg-fence-intent/1','generation':wp['generation'],'policySha256':pg_sha,'writerPolicySha256':writer_sha,'originalHbaSha256':pg['hbaSha256'],'quarantineHbaSha256':digest,'containerId':pg['containerId'],'serverPid':pg['serverPid']} or installed!={'format':'reader-container-pg-fence-installed/1','hbaSha256':digest} or reloaded.get('format')!='reader-container-pg-fence-reloaded/1' or reloaded.get('hbaSha256')!=digest or drained.get('format')!='reader-container-pg-fence-drained/1' or drained.get('hbaSha256')!=digest or sha(read_root_file('/var/lib/reader-workbench/pg-container-fence/original.hba',131072))!=pg['hbaSha256']:fail()
 d=paths._open_root_controlled_path(pg_snapshot._container(pg) if clone_path is None else clone_path)
 try:
  fd=os.open('pg_hba.conf',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=d)
  try:
   st=os.fstat(fd)
   if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_uid!=pg['hbaUid'] or st.st_gid!=pg['hbaGid'] or stat.S_IMODE(st.st_mode)!=pg['hbaMode'] or pg_control._read(fd,st.st_size)!=pg_control._hba(pg):fail()
  finally:os.close(fd)
 finally:os.close(d)
 oldnets=json.loads(docker._exec(['container','inspect','--format','{{json .NetworkSettings.Networks}}',source_policy['sourceContainerId']]),object_pairs_hook=writer._unique)
 if any(type(x) is dict and x.get('IPAddress')==np['postgresIPv4'] for x in oldnets.values()):fail()
 nft=network._nft(['-j','list','table','inet',network._TABLE])
 nft_validation.verify(nft,np)
 replay=approval._ReplayStore()
 try:records,_,tip,_=replay.read_all(wp['ownerPublicKeySha256'])
 finally:replay.close()
 return {'generation':wp['generation'],'ownerPublicKeySha256':wp['ownerPublicKeySha256'],'writerPolicySha256':writer_sha,'sourceContainerId':source_policy['sourceContainerId'],'sourceImage':source_policy['sourceImage'],'sourceVolumeName':source_policy['sourceVolumeName'],'sourceDatabaseOid':source_policy['databaseOid'],'sourceSystemIdentifier':source_policy['systemIdentifier'],'oldWeb':oldweb,'cloneContainerId':created['containerId'],'cloneVolume':cp['volumeName'],'cloneWasRunning':state,'cloneVolumeDevice':created['volumeDevice'],'cloneVolumeInode':created['volumeInode'],'retainedMedia':media_retained,'networkPolicySha256':net_sha,'clonePgPolicySha256':pg_sha,'nginxOriginalSha256':expected_nginx,'replayCount':len(records),'replayTipSha256':tip},nft
def observe(expected_nginx):
 peer._host_namespace();backup._security_visibility()
 with control.Guard(exclusive=True):
  live,nft=_live(expected_nginx);m=manifest.collect();m['live']=live;m_bytes=manifest.encode(m)
  review={'format':'reader-window-retirement-review/1','oldGeneration':live['generation'],'ownerPublicKeySha256':live['ownerPublicKeySha256'],'replayCount':live['replayCount'],'replayTipSha256':live['replayTipSha256'],'archiveManifestSha256':sha(m_bytes),'nftSnapshotSha256':sha(nft)}
  return {'format':'reader-window-retirement-candidate/1','policy':{'format':'reader-window-retirement-policy/1','review':review,'writerPolicySha256':live['writerPolicySha256']},'manifest':m,'nftBase64':base64.b64encode(nft).decode('ascii'),'live':live,'authorizationGranted':False}

# All phases retain the exclusive global guard. The durable marker persists
# until a second independently signed completion has been consumed.
def _write_once(d,name,data,mode=0o600):
 try:fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,mode,dir_fd=d)
 except FileExistsError:
  fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=d)
  try:
   st=os.fstat(fd)
   if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or stat.S_IMODE(st.st_mode)!=mode or st.st_nlink!=1 or backup._read(fd,st)!=data:fail()
  finally:os.close(fd)
  return
 try:
  view=memoryview(data)
  while view:
   n=os.write(fd,view)
   if n<=0:fail()
   view=view[n:]
  os.fsync(fd)
 finally:os.close(fd)
 os.fsync(d)
def _exists(d,name):
 try:os.stat(name,dir_fd=d,follow_symlinks=False);return True
 except FileNotFoundError:return False
def _mkdir(parent,name):
 if not re.fullmatch(r'[a-z0-9][a-z0-9_.-]{0,127}',name):fail()
 try:os.mkdir(name,0o700,dir_fd=parent);os.fsync(parent)
 except FileExistsError:pass
 fd=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=parent);backup._dir(fd,True);return fd
def _verify_review(value,policy_hash,writer_sha,owner_sha,generation):
 import host_media_attestation as attest
 fields={'format','scope','generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256','nonce','issuedAtMs','expiresAtMs','signature'}
 if type(value) is not dict or set(value)!=fields or value['format']!='reader-host-quarantine-review/1' or value['scope']!='retire-window' or value['generation']!=generation or value['writerPolicySha256']!=writer_sha or value['pgPolicySha256']!=policy_hash or value['ownerPublicKeySha256']!=owner_sha or type(value['nonce']) is not str or not re.fullmatch(r'[a-f0-9]{64}',value['nonce']) or type(value['issuedAtMs']) is not int or type(value['expiresAtMs']) is not int or not 0<value['expiresAtMs']-value['issuedAtMs']<=900000:fail()
 pub=approval._read_file('owner-key.der',0o644,44)
 if sha(pub)!=owner_sha:fail()
 sig=attest._signature(value['signature']);body=approval._DOMAIN+approval._canonical({k:v for k,v in value.items() if k!='signature'});approval._signature(body,sig,pub)
 return sha(body+sig)
def _consume_once(review,policy_hash,writer_sha,owner_sha,generation):
 digest=_verify_review(review,policy_hash,writer_sha,owner_sha,generation);replay=approval._ReplayStore()
 try:
  records,_,_,_=replay.read_all(owner_sha);same=[r for r in records if r['nonce']==review['nonce']]
  if same:
   if len(same)!=1 or same[0]['scope']!='retire-window' or same[0]['reviewSha256']!=digest or not review['issuedAtMs']<=same[0]['observedAtMs']<review['expiresAtMs']:fail()
   return
 finally:replay.close()
 approval.consume_host_approval('retire-window',generation,writer_sha,policy_hash,owner_sha)
def _old_site(live):
 if live.get('retainedMedia') is not None:retired_media.verify(live['retainedMedia'])
 if command(['/usr/bin/systemctl','show','reader-workbench-source-freeze.service','--property=ActiveState','--value']).strip()!=b'inactive' or os.path.lexists('/run/reader-workbench/source-freeze/control.sock'):fail()
 c=json.loads(docker._exec(['container','inspect','--format','{{json .}}',live['oldWeb']['id']]),object_pairs_hook=writer._unique)
 if c.get('Id')!=live['oldWeb']['id'] or c.get('Image')!=live['oldWeb']['image'] or c.get('State',{}).get('Running') is not True or c.get('HostConfig',{}).get('RestartPolicy')!=live['oldWeb']['restart']:fail()
 source=json.loads(docker._exec(['container','inspect','--format','{{json .}}',live['sourceContainerId']]),object_pairs_hook=writer._unique)
 if source.get('Id')!=live['sourceContainerId'] or source.get('Image')!=live['sourceImage'] or source.get('State',{}).get('Running') is not True or not any(x.get('Name')==live['sourceVolumeName'] and x.get('Destination')=='/var/lib/postgresql/data' for x in source.get('Mounts',[]) if type(x) is dict):fail()
 ident=clone._identity(live['sourceContainerId'])
 if ident['databaseOid']!=live['sourceDatabaseOid'] or ident['systemIdentifier']!=live['sourceSystemIdentifier'] or sha(read_root_file('/etc/nginx/conf.d/reader.example.com.conf'))!=live['nginxOriginalSha256']:fail()
 health=json.loads(command(['/usr/bin/curl','--silent','--show-error','--noproxy','*','--max-time','8','--fail','http://127.0.0.1:5588/api/health']).decode('utf8'))
 if type(health) is not dict or health.get('ok') is not True:fail()
def _tables():
 parsed=json.loads(network._nft(['-j','list','tables']).decode('utf8'),object_pairs_hook=writer._unique)
 if type(parsed) is not dict or type(parsed.get('nftables')) is not list:fail()
 return any(type(x) is dict and type(x.get('table')) is dict and x['table'].get('family')=='inet' and x['table'].get('name')==network._TABLE for x in parsed['nftables'])
def _load_inputs():
 if os.path.lexists('/etc/reader-workbench/retire-window.json'):
  p_raw=approval._read_file('retire-window.json',0o600,16384);m_raw=approval._read_file('retire-window-manifest.json',0o600,1024*1024)
 else:
  marker=json.loads(read_root_file('/var/lib/reader-workbench/retirement-control/in-progress.json',16384).decode('ascii'),object_pairs_hook=writer._unique)
  g=marker.get('oldGeneration') if type(marker) is dict else None
  if type(g) is not str or not re.fullmatch(r'[a-f0-9]{64}',g):fail()
  p_raw=read_root_file('/etc/reader-workbench/window-archives/'+g+'/retire-window.json',16384)
  m_raw=approval._read_file('retire-window-manifest.json',0o600,1024*1024) if os.path.lexists('/etc/reader-workbench/retire-window-manifest.json') else read_root_file('/etc/reader-workbench/window-archives/'+g+'/retire-window-manifest.json',1024*1024)
 p=json.loads(p_raw.decode('ascii'),object_pairs_hook=writer._unique);m=json.loads(m_raw.decode('ascii'),object_pairs_hook=writer._unique)
 generation=p.get('review',{}).get('oldGeneration') if type(p) is dict else None
 if type(generation) is not str or not re.fullmatch(r'[a-f0-9]{64}',generation):fail()
 saved='/etc/reader-workbench/window-archives/'+generation+'/retire-window-approval.json'
 a_raw=read_root_file(saved,16384) if os.path.lexists(saved) else approval._read_file('retire-window-approval.json',0o600,16384)
 a=json.loads(a_raw.decode('ascii'),object_pairs_hook=writer._unique)
 if p_raw!=manifest.encode(p) or m_raw!=manifest.encode(m) or type(p) is not dict or set(p)!={'format','review','writerPolicySha256'} or p.get('format')!='reader-window-retirement-policy/1' or type(p.get('review')) is not dict or sha(m_raw)!=p['review'].get('archiveManifestSha256'):fail()
 review=p['review'];live=m.get('live');
 if type(live) is not dict or review.get('oldGeneration')!=live.get('generation') or review.get('ownerPublicKeySha256')!=live.get('ownerPublicKeySha256') or review.get('replayCount')!=live.get('replayCount') or review.get('replayTipSha256')!=live.get('replayTipSha256') or p['writerPolicySha256']!=live.get('writerPolicySha256'):fail()
 _verify_review(a,sha(p_raw),p['writerPolicySha256'],review['ownerPublicKeySha256'],review['oldGeneration'])
 return p,m,a,p_raw,m_raw,a_raw
def prepare():
 peer._host_namespace();backup._security_visibility();p,m,a,p_raw,m_raw,a_raw=_load_inputs();review=p['review'];live=m['live'];generation=review['oldGeneration']
 with control.Guard(exclusive=True,allow_marker=True) as guard:
  marker=manifest.encode({'format':'reader-retirement-in-progress/1','oldGeneration':generation,'policySha256':sha(p_raw)})
  if not _exists(guard.d,'in-progress.json'):
   actual,nft=_live(live['nginxOriginalSha256']);current=manifest.collect();current['live']=actual
   if actual!=live or manifest.encode(current)!=m_raw or sha(nft)!=review['nftSnapshotSha256']:fail()
   _write_once(guard.d,'in-progress.json',marker)
  else:
   fd=os.open('in-progress.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=guard.d)
   try:
    if backup._read(fd,backup._file(fd,0o600))!=marker:fail()
   finally:os.close(fd)
  _consume_once(a,sha(p_raw),p['writerPolicySha256'],review['ownerPublicKeySha256'],generation)
  root=paths._open_root_controlled_path('/var/lib/reader-workbench');etc=paths._open_root_controlled_path('/etc/reader-workbench');opened=[];journal_locks=[]
  try:
   vr=_mkdir(root,'window-archives');opened.append(vr);vgen=_mkdir(vr,generation);opened.append(vgen);vj=_mkdir(vgen,'journals');opened.append(vj)
   er=_mkdir(etc,'window-archives');opened.append(er);egen=_mkdir(er,generation);opened.append(egen)
   _write_once(vgen,'policy.json',p_raw);_write_once(vgen,'manifest.json',m_raw);_write_once(vgen,'initial-approval.json',a_raw)
   for item in m['directories']:
    if not any(x['name']=='.lock' for x in item['files']):continue
    parent=vj if _exists(vj,item['name']) else root
    directory=os.open(item['name'],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=parent);journal_locks.append(directory)
    lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory);journal_locks.append(lock);backup._file(lock,0o600,True);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
   _old_site(live)
   # Never trust a durable step marker without rechecking its physical effect.
   if _exists(vgen,'01-clone-stopped.json') and json.loads(docker._exec(['container','inspect','--format','{{json .State.Running}}',live['cloneContainerId']])) is not False:fail()
   if _exists(vgen,'02-nft-intent.json'):
    saved=read_root_file('/var/lib/reader-workbench/window-archives/'+generation+'/nft-snapshot.json',1048576)
    if sha(saved)!=review['nftSnapshotSha256']:fail()
   if _exists(vgen,'03-nft-removed.json') and _tables():fail()
   if not _exists(vgen,'01-clone-stopped.json'):
    _write_once(vgen,'00-clone-stop-intent.json',manifest.encode({'cloneContainerId':live['cloneContainerId']}))
    state=json.loads(docker._exec(['container','inspect','--format','{{json .State.Running}}',live['cloneContainerId']]))
    if state is True:docker._exec(['container','stop','--time','30',live['cloneContainerId']])
    elif state is not False:fail()
    if json.loads(docker._exec(['container','inspect','--format','{{json .State.Running}}',live['cloneContainerId']])) is not False:fail()
    _write_once(vgen,'01-clone-stopped.json',manifest.encode({'cloneContainerId':live['cloneContainerId']}))
   if not _exists(vgen,'03-nft-removed.json'):
    if not _exists(vgen,'02-nft-intent.json'):
     if not _tables():fail()
     nft=network._nft(['-j','list','table','inet',network._TABLE])
     if sha(nft)!=review['nftSnapshotSha256']:fail()
     _write_once(vgen,'nft-snapshot.json',nft);_write_once(vgen,'02-nft-intent.json',manifest.encode({'nftSnapshotSha256':sha(nft)}))
    if _tables():
     nft=network._nft(['-j','list','table','inet',network._TABLE])
     if sha(nft)!=review['nftSnapshotSha256']:fail()
     network._nft(['delete','table','inet',network._TABLE])
    if _tables():fail()
    _write_once(vgen,'03-nft-removed.json',manifest.encode({'nftSnapshotSha256':review['nftSnapshotSha256']}))
   _old_site(live)
   for item in m['directories']:archive.move_directory(root,vj,item)
   for item in m['policyFiles']:archive.move_file(etc,egen,item)
   for item in m['directories']:
    if any(x['name']=='.lock' for x in item['files']):archive.create_fresh_directory(root,item['name'])
    else:archive.create_empty_directory(root,item['name'])
   for item in m['directories']:
    if archive.directory(vj,item['name'])!=item:fail()
   for item in m['policyFiles']:
    if archive.file(egen,item['name'])!=item:fail()
   _old_site(live)
   completion={'format':'reader-window-retirement-complete/1','oldGeneration':generation,'policySha256':sha(p_raw),'archiveManifestSha256':review['archiveManifestSha256'],'nftSnapshotSha256':review['nftSnapshotSha256'],'replayCount':review['replayCount'],'replayTipSha256':review['replayTipSha256'],'archiveVerified':True,'nftRetired':True}
   _write_once(vgen,'completion-draft.json',manifest.encode(completion))
   try:initial=archive.file(etc,'retire-window-approval.json')
   except FileNotFoundError:initial=None
   if initial is not None:archive.move_file(etc,egen,initial)
   elif not _exists(egen,'retire-window-approval.json'):fail()
   return {'format':'reader-window-retirement-completion-candidate/1','policy':p,'completion':completion,'requiresOwnerCompletionSignature':True,'newWindowAuthorized':False}
  finally:
   for fd in reversed(journal_locks):os.close(fd)
   for fd in reversed(opened):os.close(fd)
   os.close(etc);os.close(root)

def verify_archived_files(generation,m,review):
 if type(generation) is not str or not re.fullmatch(r'[a-f0-9]{64}',generation) or type(m) is not dict or type(m.get('directories')) is not list or type(m.get('policyFiles')) is not list:fail()
 vj=paths._open_root_controlled_path('/var/lib/reader-workbench/window-archives/'+generation+'/journals')
 egen=paths._open_root_controlled_path('/etc/reader-workbench/window-archives/'+generation)
 try:
  for item in m['directories']:
   if archive.directory(vj,item['name'])!=item:fail()
  for item in m['policyFiles']:
   if archive.file(egen,item['name'])!=item:fail()
 finally:os.close(egen);os.close(vj)
 nft=read_root_file('/var/lib/reader-workbench/window-archives/'+generation+'/nft-snapshot.json',1048576)
 if sha(nft)!=review['nftSnapshotSha256']:fail()

def verified_replay_prefix(records,owner_public,new_generation):
 import host_window_retirement_protocol as protocol
 root='/var/lib/reader-workbench/window-archives'
 d=paths._open_root_controlled_path(root)
 try:names=sorted(os.listdir(d))
 finally:os.close(d)
 candidates=[]
 for name in names:
  if not re.fullmatch(r'[a-f0-9]{64}',name):fail()
  path=root+'/'+name
  c_raw=read_root_file(path+'/completion.json',16384);c=json.loads(c_raw.decode('ascii'),object_pairs_hook=writer._unique)
  if type(c) is not dict or type(c.get('replayCount')) is not int:fail()
  candidates.append((c['replayCount'],name,c,c_raw))
 if not candidates:fail()
 candidates.sort(reverse=True)
 if len(candidates)>1 and candidates[0][0]==candidates[1][0]:fail()
 _,g,c,c_raw=candidates[0];path=root+'/'+g
 p_raw=read_root_file(path+'/policy.json',16384);m_raw=read_root_file(path+'/manifest.json',1048576)
 a_raw=read_root_file(path+'/initial-approval.json',16384);b_raw=read_root_file(path+'/completion-approval.json',16384)
 p=json.loads(p_raw.decode('ascii'),object_pairs_hook=writer._unique);m=json.loads(m_raw.decode('ascii'),object_pairs_hook=writer._unique)
 a=json.loads(a_raw.decode('ascii'),object_pairs_hook=writer._unique);b=json.loads(b_raw.decode('ascii'),object_pairs_hook=writer._unique)
 if manifest.encode(m)!=m_raw or sha(m_raw)!=p['review']['archiveManifestSha256'] or p['review']['oldGeneration']!=g:fail()
 protocol.validate_signed_retirement(records,p,p_raw,a,c,c_raw,b,owner_public,new_generation)
 verify_archived_files(g,m,p['review'])
 return p['review']['replayCount']

def finalize():
 import host_window_retirement_protocol as protocol
 peer._host_namespace();backup._security_visibility();p,m,a,p_raw,m_raw,a_raw=_load_inputs();r=p['review'];generation=r['oldGeneration'];live=m['live']
 with control.Guard(exclusive=True,allow_marker=True) as guard:
  expected=manifest.encode({'format':'reader-retirement-in-progress/1','oldGeneration':generation,'policySha256':sha(p_raw)})
  if read_root_file('/var/lib/reader-workbench/retirement-control/in-progress.json',16384)!=expected:fail()
  draft_path='/var/lib/reader-workbench/window-archives/'+generation+'/completion-draft.json'
  c_raw=read_root_file(draft_path,16384);c=json.loads(c_raw.decode('ascii'),object_pairs_hook=writer._unique)
  etc_archive='/etc/reader-workbench/window-archives/'+generation+'/'
  cr=approval._read_file('retire-window-completion.json',0o600,16384) if os.path.lexists('/etc/reader-workbench/retire-window-completion.json') else read_root_file(etc_archive+'retire-window-completion.json',16384)
  if cr!=c_raw or manifest.encode(c)!=c_raw:fail()
  b_raw=approval._read_file('retire-window-approval.json',0o600,16384) if os.path.lexists('/etc/reader-workbench/retire-window-approval.json') else read_root_file(etc_archive+'retire-window-completion-approval.json',16384);b=json.loads(b_raw.decode('ascii'),object_pairs_hook=writer._unique)
  _verify_review(b,sha(c_raw),p['writerPolicySha256'],r['ownerPublicKeySha256'],generation)
  _old_site(live)
  if _tables() or json.loads(docker._exec(['container','inspect','--format','{{json .State.Running}}',live['cloneContainerId']])) is not False:fail()
  verify_archived_files(generation,m,r)
  _consume_once(b,sha(c_raw),p['writerPolicySha256'],r['ownerPublicKeySha256'],generation)
  replay=approval._ReplayStore()
  try:records,_,_,_=replay.read_all(r['ownerPublicKeySha256'])
  finally:replay.close()
  pub=approval._read_file('owner-key.der',0o644,44)
  # A different synthetic generation is used only to check the old chain;
  # actual future genesis checks its own generation again.
  test_generation='0'*64 if generation!='0'*64 else '1'*64
  protocol.validate_signed_retirement(records,p,p_raw,a,c,c_raw,b,pub,test_generation)
  vg=paths._open_root_controlled_path('/var/lib/reader-workbench/window-archives/'+generation)
  try:
   _write_once(vg,'completion.json',c_raw);_write_once(vg,'completion-approval.json',b_raw)
  finally:os.close(vg)
  etc=paths._open_root_controlled_path('/etc/reader-workbench');dest=paths._open_root_controlled_path(etc_archive.rstrip('/'))
  try:
   for name in ('retire-window.json','retire-window-manifest.json','retire-window-completion.json'):
    if _exists(etc,name):archive.move_file(etc,dest,archive.file(etc,name))
    elif not _exists(dest,name):fail()
   if _exists(etc,'retire-window-approval.json'):
    if _exists(dest,'retire-window-completion-approval.json'):fail()
    archive._rename_noreplace(etc,'retire-window-approval.json',dest,'retire-window-completion-approval.json')
   if read_root_file(etc_archive+'retire-window-completion-approval.json',16384)!=b_raw:fail()
  finally:os.close(dest);os.close(etc)
  verify_archived_files(generation,m,r);_old_site(live)
  # Marker removal is the final operation; prior failure remains fail-closed.
  os.unlink('in-progress.json',dir_fd=guard.d);os.fsync(guard.d)
  return {'format':'reader-window-retirement-finalized/1','oldGeneration':generation,'newWindowAuthorized':False}
