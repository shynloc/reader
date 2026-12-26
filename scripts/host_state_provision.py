"""Provision a single empty reviewed state volume while the candidate gate is held."""
import hashlib,json,os,re,stat,uuid
import host_clone_identity as identity
import host_clone_pg_import as clone
import host_docker_runner_binding as docker
import host_fresh_media_volume as fresh
import host_hba_backup as backup
import host_media_attestation as attest
import host_media_quarantine as paths
import host_production_authority as native
import host_production_runner as runner
import host_quarantine_approval as approval
import host_writer_quarantine as writer

MARKER='.reader-production-release-state'
DOMAIN=b'reader-production-stable-target:v2\0'
def fail():raise RuntimeError('State volume provisioning refused; preserve existing evidence.')
def digest(v):return hashlib.sha256(v).hexdigest()
def _mounts(config):
 target='/var/lib/docker/volumes/'+config['stateVolume']+'/_data'
 def sample():
  ids=docker._exec(['container','ls','--all','--quiet','--no-trunc']).splitlines();found=set()
  if len(ids)>10000 or len(set(ids))!=len(ids) or any(not re.fullmatch(r'[a-f0-9]{64}',i) for i in ids):fail()
  for ident in ids:
   values=json.loads(docker._exec(['container','inspect','--format','{{json .Mounts}}',ident]),object_pairs_hook=writer._unique)
   if values is None:values=[]
   if type(values) is not list:fail()
   for m in values:
    if type(m) is not dict:fail()
    if m.get('Type')=='volume' and m.get('Name')==config['stateVolume']:found.add(ident)
    if m.get('Type')=='bind':
     source=m.get('Source')
     if type(source) is not str or not source.startswith('/'):fail()
     source=os.path.realpath(source)
     if source==target or source.startswith(target+'/') or target.startswith(source.rstrip('/')+'/'):found.add(ident)
  return found
 first=sample();second=sample()
 if first!=second or first!={config['runnerId']}:fail()

def _facts(gate,store_id,expected_marker=None):
 native.assert_native_production_gate(gate)
 if gate is not native._CANDIDATE:fail()
 config,runner_sha,wp,writer_sha=runner._config();pg=clone.require_completed_reader_clone();media=fresh.require_fresh_media_volume()
 if (config['format']!='reader-production-runner/4' or pg['runnerPolicySha256']!=runner_sha or media['runnerPolicySha256']!=runner_sha or pg['generation']!=wp['generation'] or media['generation']!=wp['generation'] or media['reviewedRunnerRunning'] is not False):fail()
 runner._container(config);_mounts(config)
 daemon=docker._exec(['info','--format','{{.ID}}']).strip()
 if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9:._-]{0,127}',daemon):fail()
 matches=[]
 for entry in wp['containers']:
  item=json.loads(docker._exec(['container','inspect','--format','{{json .}}',entry['id']]),object_pairs_hook=writer._unique)
  ports=item.get('HostConfig',{}).get('PortBindings',{});published=ports.get('3000/tcp') if type(ports) is dict else None
  if type(published) is list and len(published)==1 and published[0].get('HostIp') in ('127.0.0.1','::1') and published[0].get('HostPort')=='5588':
   if writer._inspect(entry)!=(False,'no'):fail()
   labels=item.get('Config',{}).get('Labels',{});project=labels.get('com.docker.compose.project') if type(labels) is dict else None
   if type(project) is not str or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,127}',project):fail()
   matches.append(project)
 if len(matches)!=1:fail()
 volume=config['stateVolume'];path='/var/lib/docker/volumes/'+volume+'/_data';directory=paths._open_root_controlled_path(path)
 try:
  st=os.fstat(directory)
  if not stat.S_ISDIR(st.st_mode) or st.st_uid!=100 or st.st_gid!=101 or stat.S_IMODE(st.st_mode)!=0o700 or not backup._known_xattrs(directory):fail()
  backup._mount(directory,('ext4','xfs'))
  if sorted(os.listdir(directory))!=([] if expected_marker is None else [MARKER]):fail()
  if expected_marker is not None:
   fd=os.open(MARKER,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
   try:
    marker=os.fstat(fd)
    if not stat.S_ISREG(marker.st_mode) or marker.st_nlink!=1 or marker.st_uid!=100 or marker.st_gid!=101 or stat.S_IMODE(marker.st_mode)!=0o600 or not 0<marker.st_size<=4096 or not backup._known_xattrs(fd) or backup._read(fd,marker)!=expected_marker or backup._content_id(os.fstat(fd))!=backup._content_id(marker) or backup._content_id(os.stat(MARKER,dir_fd=directory,follow_symlinks=False))!=backup._content_id(marker):fail()
   finally:os.close(fd)
  fields={'daemonId':daemon,'composeProject':matches[0],'pgDatabase':'reader','pgDatabaseOid':pg['databaseOid'],'pgSystemIdentifier':pg['systemIdentifier'],'pgRole':'reader','pgVolumeName':pg['volumeName'],'pgVolumeIdentitySha256':identity._volume(pg['volumeName']),'pgVolumeDestination':'/var/lib/postgresql/data','mediaVolumeName':media['volumeName'],'mediaVolumeIdentitySha256':identity._volume(media['volumeName']),'mediaDestination':'/app/var/media','stateVolumeName':volume,'stateVolumeIdentitySha256':identity._volume(volume),'stateDestination':'/run/reader-release-state','stateStoreId':store_id}
  if len({fields[k] for k in ('pgVolumeName','mediaVolumeName','stateVolumeName')})!=3 or len({fields[k] for k in ('pgVolumeIdentitySha256','mediaVolumeIdentitySha256','stateVolumeIdentitySha256')})!=3:fail()
  result={'format':'reader-state-provision-review/1','generation':wp['generation'],'writerPolicySha256':writer_sha,'ownerPublicKeySha256':wp['ownerPublicKeySha256'],'facts':fields,'stateDevice':str(st.st_dev),'stateInode':str(st.st_ino)}
  if backup._id(os.fstat(directory))!=backup._id(st) or backup._id(os.stat(path,follow_symlinks=False))!=backup._id(st):fail()
 finally:os.close(directory)
 native.assert_native_production_gate(gate);_mounts(config)
 return result

def observe(gate):
 if getattr(gate,'state_provision_review',None) is not None:fail()
 store_id=str(uuid.uuid4());review=_facts(gate,store_id);review_sha=digest(identity._canonical(review));target=digest(DOMAIN+attest._canonical(review['facts']))
 candidate={'format':'reader-state-provision-candidate/1','generation':review['generation'],'writerPolicySha256':review['writerPolicySha256'],'ownerPublicKeySha256':review['ownerPublicKeySha256'],'review':review,'reviewSha256':review_sha,'stableTargetFingerprint':target,'stateStoreId':store_id,'authorizationGranted':False}
 gate.state_provision_review=candidate
 return candidate

def provision(gate):
 c=getattr(gate,'state_provision_review',None)
 if type(c) is not dict or _facts(gate,c['stateStoreId'])!=c['review'] or digest(identity._canonical(c['review']))!=c['reviewSha256'] or digest(DOMAIN+attest._canonical(c['review']['facts']))!=c['stableTargetFingerprint']:fail()
 approval.consume_host_approval('state-provision',c['generation'],c['writerPolicySha256'],c['reviewSha256'],c['ownerPublicKeySha256'])
 if _facts(gate,c['stateStoreId'])!=c['review']:fail()
 config,_,_,_=runner._config();path='/var/lib/docker/volumes/'+config['stateVolume']+'/_data';directory=paths._open_root_controlled_path(path)
 marker=attest._canonical({'format':'reader-production-release-state-marker/2','stateStoreId':c['stateStoreId'],'stableTargetFingerprint':c['stableTargetFingerprint']})+b'\n'
 try:
  st=os.fstat(directory)
  if str(st.st_dev)!=c['review']['stateDevice'] or str(st.st_ino)!=c['review']['stateInode'] or os.listdir(directory):fail()
  fd=os.open(MARKER,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory)
  try:
   os.fchown(fd,100,101);os.fchmod(fd,0o600);view=memoryview(marker)
   while view:
    n=os.write(fd,view)
    if n<=0:fail()
    view=view[n:]
   os.fsync(fd)
  finally:os.close(fd)
  os.fsync(directory)
 finally:os.close(directory)
 if _facts(gate,c['stateStoreId'],marker)!=c['review']:fail()
 gate.state_provision_review=None
 return {'format':'reader-state-provisioned/1','generation':c['generation'],'stateStoreId':c['stateStoreId'],'stableTargetFingerprint':c['stableTargetFingerprint'],'markerSha256':digest(marker),'authorizationGranted':False}
