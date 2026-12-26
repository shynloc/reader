#!/usr/bin/python3 -I
"""One-way, journalled clone traffic switch; never releases the old source lock.

Runs only from an already completed Owner-approved clone cutover. All inputs are
non-secret paths or hashes; an interrupted attempt is retained, never retried.
"""
import hashlib,json,os,re,socket,stat,subprocess,sys,time
from urllib.parse import urlsplit
sys.dont_write_bytecode=True

def fail(): raise RuntimeError('traffic switch refused; preserve journal and inspect')
def cmd(args,limit=8*1024*1024,timeout=30,extra_env=None,input_data=None):
 environment={'PATH':'/usr/bin:/bin','LANG':'C','LC_ALL':'C','DOCKER_CONFIG':'/dev/null'}
 if extra_env:environment.update(extra_env)
 r=subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=timeout,check=False,env=environment,**({'stdin':subprocess.DEVNULL} if input_data is None else {'input':input_data}))
 if r.returncode!=0 or len(r.stdout)>limit:fail()
 return r.stdout
def hash_(x):return hashlib.sha256(x).hexdigest()
def read(path,mode=None,limit=1048576):
 if type(path) is not str or not path.startswith('/') or '..' in path.split('/'):fail()
 s=os.lstat(path)
 if not stat.S_ISREG(s.st_mode) or stat.S_ISLNK(s.st_mode) or s.st_uid!=0 or s.st_gid!=0 or s.st_nlink!=1 or s.st_mode&0o022 or mode is not None and stat.S_IMODE(s.st_mode)!=mode:fail()
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
 try:
  b=os.fstat(fd);data=b''
  while True:
   x=os.read(fd,65536)
   if not x:break
   data+=x
   if len(data)>limit:fail()
  a=os.fstat(fd);q=os.stat(path,follow_symlinks=False)
  if any(getattr(b,k)!=getattr(a,k) or getattr(b,k)!=getattr(q,k) for k in ('st_dev','st_ino','st_size','st_mtime_ns','st_ctime_ns')):fail()
  return data,b
 finally:os.close(fd)
def docker(*args):return cmd(['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null',*args])
def ensure_hash(v):return type(v) is str and re.fullmatch(r'[a-f0-9]{64}',v) is not None and v!='0'*64
def nginx_candidate(old,token):
 if type(old) is not bytes or type(token) is not str or not re.fullmatch(r'[a-f0-9]{32,64}',token):fail()
 anchor=b'    add_header X-Content-Type-Options "nosniff" always;\n';proxy=b'        proxy_pass http://127.0.0.1:5588;\n'
 if old.count(anchor)!=1 or old.count(proxy)!=1:fail()
 return old.replace(anchor,anchor+b'    add_header X-Reader-Cutover '+token.encode('ascii')+b' always;\n').replace(proxy,b'        proxy_pass http://127.0.0.1:5589;\n        proxy_hide_header X-Reader-Cutover;\n')
def container_ids(project,service):
 data=docker('ps','-aq','--filter','label=com.docker.compose.project='+project,'--filter','label=com.docker.compose.service='+service).decode('ascii').splitlines()
 if any(not re.fullmatch(r'[a-f0-9]{12,64}',v) for v in data):fail()
 return data
def inspect(id):return json.loads(docker('container','inspect','--format','{{json .}}',id).decode(),object_pairs_hook=unique)
def unique(pairs):
 o={}
 for k,v in pairs:
  if k in o:fail()
  o[k]=v
 return o
def wait_healthy(project,service,image,timeout=150):
 deadline=time.monotonic()+timeout
 while time.monotonic()<deadline:
  ids=container_ids(project,service)
  if len(ids)!=1:fail()
  c=inspect(ids[0]);state=c.get('State',{});health=state.get('Health',{}).get('Status')
  if state.get('Running') is not True or health=='unhealthy' or c.get('Image')!=image:fail()
  if health=='healthy':return c['Id']
  time.sleep(2)
 fail()
def write_record(directory,name,value):
 data=(json.dumps(value,sort_keys=True,separators=(',',':'))+'\n').encode('ascii');fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory)
 try:
  view=memoryview(data)
  while view:
   n=os.write(fd,view)
   if n<=0:fail()
   view=view[n:]
  os.fsync(fd)
 finally:os.close(fd)
 os.fsync(directory)
def main():
 if os.geteuid()!=0 or sys.argv[1:]:fail()
 for path in ('/','/usr','/usr/local','/usr/local/lib','/usr/local/lib/reader-workbench'):
  st=os.lstat(path)
  if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or st.st_mode&0o7022:fail()
 sys.path.insert(0,'/usr/local/lib/reader-workbench')
 import host_source_release as source
 import host_reader_source_freeze as freeze
 import host_clone_pg_import as clone
 import host_production_runner as runner
 import host_media_quarantine as paths
 raw=sys.stdin.buffer.read(8193)
 if not 0<len(raw)<=8192:fail()
 config=json.loads(raw.decode('utf8'),object_pairs_hook=unique)
 keys={'project','composePath','composeSha256','overlayPath','overlaySha256','envPath','nginxPath','nginxOriginalSha256','nginxCandidatePath','nginxCandidateSha256','trafficToken','hostname'}
 if type(config) is not dict or set(config)!=keys|{'ownerClaim'} or not all(type(config[k]) is str for k in keys):fail()
 claim=config.pop('ownerClaim')
 if type(claim) is not dict or set(claim)!={'ownerId','code'} or type(claim['ownerId']) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}',claim['ownerId']) or type(claim['code']) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{43}',claim['code']):fail()
 if not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,62}',config['project']) or config['project']=='reader' or not re.fullmatch(r'[a-z0-9.-]+',config['hostname']) or not re.fullmatch(r'[a-f0-9]{32,64}',config['trafficToken']) or not all(ensure_hash(config[k]) for k in ('composeSha256','overlaySha256','nginxOriginalSha256','nginxCandidateSha256')):fail()
 if config['nginxPath']!='/etc/nginx/conf.d/'+config['hostname']+'.conf' or config['envPath']!='/etc/reader-workbench/workbench-runtime.env':fail()
 for key in ('composePath','overlayPath','envPath','nginxPath','nginxCandidatePath'):
  directory=paths._open_root_controlled_path(os.path.dirname(config[key]));os.close(directory)
 cp,_,_=source._cutover();frozen=freeze.require_reader_source_frozen();runner_config,_,_,_=runner._config();clone_policy,_=clone._policy()
 if frozen['generation']!=cp['sourceFreezeGeneration']:fail()
 import host_fresh_media_volume as fresh_media
 isolated=fresh_media.require_isolated_media_for_cutover(frozen['generation'],cp['mediaVolumeName'])
 compose,_=read(config['composePath']);overlay,_=read(config['overlayPath']);environment,_=read(config['envPath'],0o600);environment_hash=hash_(environment);del environment;old,oldstat=read(config['nginxPath']);candidate,_=read(config['nginxCandidatePath'])
 if hash_(compose)!=config['composeSha256'] or hash_(overlay)!=config['overlaySha256'] or hash_(old)!=config['nginxOriginalSha256'] or hash_(candidate)!=config['nginxCandidateSha256']:fail()
 if candidate!=nginx_candidate(old,config['trafficToken']):fail()
 if inspect(cp['pgContainerId']).get('State',{}).get('Running') is not False:fail()
 for volume in (cp['pgVolumeName'],cp['mediaVolumeName']):
  for ident in docker('ps','-aq','--filter','volume='+volume).decode('ascii').splitlines():
   if inspect(ident).get('State',{}).get('Running') is True:fail()
 if container_ids(config['project'],'postgres') or container_ids(config['project'],'web') or container_ids(config['project'],'migrate'):fail()
 sock=socket.socket();
 try:sock.bind(('127.0.0.1',5589))
 finally:sock.close()
 args=['compose','--project-name',config['project'],'--env-file',config['envPath'],'-f',config['composePath'],'-f',config['overlayPath']]
 compose_env={'READER_CUTOVER_PG_IMAGE':clone_policy['imageId'],'READER_CUTOVER_APP_IMAGE':runner_config['runnerImage'],'READER_CUTOVER_PG_VOLUME':cp['pgVolumeName'],'READER_CUTOVER_MEDIA_VOLUME':cp['mediaVolumeName'],'APP_PORT':'5589'}
 def compose_docker(*more):return cmd(['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null',*args,*more],extra_env=compose_env)
 model=json.loads(compose_docker('config','--format','json').decode('utf8'),object_pairs_hook=unique);services=model.get('services',{});web=services.get('web',{});pg=services.get('postgres',{})
 if set(services)!={'web','postgres','migrate'} or any(type(x) is not dict for x in (web,pg)):fail()
 if web.get('restart')!='no':fail()
 for service in (web,pg):
  if service.get('privileged',False) or service.get('network_mode')=='host' or service.get('build') is not None:fail()
 def image_id(image):
  v=json.loads(docker('image','inspect','--format','{{json .Id}}',image));
  if type(v) is not str or not re.fullmatch(r'sha256:[a-f0-9]{64}',v):fail()
  return v
 app_image=image_id(web.get('image'));pg_image=image_id(pg.get('image'))
 if app_image!=runner_config['runnerImage'] or pg_image!=clone_policy['imageId']:fail()
 env=web.get('environment',{});url=urlsplit(env.get('DATABASE_URL',''))
 if env.get('WB_WORKER_DISABLED')!='1' or env.get('WB_MEDIA_DIR')!='/app/var/media' or env.get('APP_URL')!='https://'+config['hostname'] or url.scheme not in ('postgres','postgresql') or url.hostname!='postgres' or url.path!='/reader' or not url.username or not url.password or not env.get('WB_MASTER_KEY'):fail()
 ports=web.get('ports');
 if type(ports) is not list or len(ports)!=1 or str(ports[0].get('published'))!='5589' or ports[0].get('target')!=3000 or ports[0].get('host_ip')!='127.0.0.1' or pg.get('ports'):fail()
 def volume(s,dest,expected):
  mounts=s.get('volumes');return type(mounts) is list and len(mounts)==1 and mounts[0].get('type')=='volume' and mounts[0].get('target')==dest and model.get('volumes',{}).get(mounts[0].get('source'),{}).get('name')==expected
 if not volume(pg,'/var/lib/postgresql/data',cp['pgVolumeName']) or not volume(web,'/app/var/media',cp['mediaVolumeName']):fail()
 def stable_inputs():
  if hash_(read(config['composePath'])[0])!=config['composeSha256'] or hash_(read(config['overlayPath'])[0])!=config['overlaySha256'] or hash_(read(config['envPath'],0o600)[0])!=environment_hash or freeze.require_reader_source_frozen()['generation']!=frozen['generation']:fail()
  if fresh_media.require_isolated_media_for_cutover(frozen['generation'],cp['mediaVolumeName'])!=isolated:fail()
 parent=paths._open_root_controlled_path('/var/lib/reader-workbench')
 try:
  os.mkdir('traffic-switch',0o700,dir_fd=parent);os.fsync(parent)
  journal=os.open('traffic-switch',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=parent)
  try:
   write_record(journal,'00-intent.json',{'format':'reader-traffic-switch/1','operationId':cp['operationId'],'sourceFreezeGeneration':frozen['generation'],'project':config['project'],'nginxOriginalSha256':hash_(old),'nginxCandidateSha256':hash_(candidate)})
   stable_inputs();compose_docker('up','--no-deps','--no-build','--pull','never','-d','postgres');pg_id=wait_healthy(config['project'],'postgres',pg_image);stable_inputs();write_record(journal,'01-pg.json',{'containerId':pg_id})
   # The verified clone release is immutable at this point and public traffic
   # still points at the old service. Bind the reset to the actual new PG
   # volume/cluster, preserve the owner ID, then record its transaction receipt.
   pg_facts=source._target(pg_id,'postgres',cp['pgVolumeName'],'/var/lib/postgresql/data')
   clone_journal=clone._Journal()
   try:
    created=clone_journal.read('created.json');restored=clone_journal.read('restored.json');identity=clone._identity(pg_id)
    if pg_facts['project']!=config['project'] or created.get('initiallyEmpty') is not True or restored.get('restoreExitCode')!=0 or created.get('identity')!=restored.get('identity') or pg_facts['volumeDevice']!=created.get('volumeDevice') or pg_facts['volumeInode']!=created.get('volumeInode') or any(identity[k]!=created['identity'][k] for k in ('databaseOid','systemIdentifier')):fail()
   finally:clone_journal.close()
   claim_sha=hash_(b'reader-owner-claim-v1\0'+claim['code'].encode('ascii'))
   write_record(journal,'02-owner-claim-intent.json',{'format':'reader-owner-claim-intent/1','ownerId':claim['ownerId'],'claimSha256':claim_sha,'cutoverPolicySha256':source._cutover()[1],'databaseOid':identity['databaseOid'],'systemIdentifier':identity['systemIdentifier']})
   command=['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null',*args,'run','--no-deps','--no-build','--pull','never','--rm','-T','web','sh','-c','exec node /app/scripts/arm-owner-claim.mjs "$1" "$2" "$3" 3<&0','owner-claim',claim['ownerId'],identity['databaseOid'],identity['systemIdentifier']]
   response=json.loads(cmd(command,8192,60,compose_env,claim['code'].encode('ascii')).decode('ascii'),object_pairs_hook=unique)
   if response!={'ok':True,'ownerIdPreserved':True,'priorSessionsRevoked':True}:fail()
   write_record(journal,'02-owner-claim-complete.json',{'format':'reader-owner-claim-complete/1','ownerId':claim['ownerId'],'claimSha256':claim_sha,'priorSessionsRevoked':True})
   del claim
   compose_docker('up','--no-deps','--no-build','--pull','never','-d','web');web_id=wait_healthy(config['project'],'web',app_image);stable_inputs();write_record(journal,'02-web.json',{'containerId':web_id})
   web_facts=source._target(web_id,'web',cp['mediaVolumeName'],'/app/var/media');pg_facts=source._target(pg_id,'postgres',cp['pgVolumeName'],'/var/lib/postgresql/data')
   if web_facts['project']!=config['project'] or pg_facts['project']!=config['project'] or not set(web_facts['networkIds']).intersection(pg_facts['networkIds']):fail()
   clone_journal=clone._Journal()
   try:
    created=clone_journal.read('created.json');restored=clone_journal.read('restored.json');identity=clone._identity(pg_id)
    if created.get('initiallyEmpty') is not True or restored.get('restoreExitCode')!=0 or created.get('identity')!=restored.get('identity') or pg_facts['volumeDevice']!=created.get('volumeDevice') or pg_facts['volumeInode']!=created.get('volumeInode') or any(identity[k]!=created['identity'][k] for k in ('databaseOid','systemIdentifier')):fail()
   finally:clone_journal.close()
   if freeze.require_reader_source_frozen()['generation']!=frozen['generation'] or read(config['nginxPath'])[0]!=old:fail()
   directory=os.open('/etc/nginx/conf.d',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC);name=os.path.basename(config['nginxPath']);backup='.reader-precutover-'+cp['operationId'];temp='.reader-cutover-'+cp['operationId']
   try:
    os.link(name,backup,src_dir_fd=directory,dst_dir_fd=directory,follow_symlinks=False);linked=os.stat(backup,dir_fd=directory,follow_symlinks=False)
    if (linked.st_dev,linked.st_ino)!=(oldstat.st_dev,oldstat.st_ino):fail()
    write_record(journal,'03-nginx-intent.json',{'backup':backup,'oldInode':str(oldstat.st_ino),'candidateSha256':hash_(candidate)})
    oldfd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=directory);fd=os.open(temp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,stat.S_IMODE(oldstat.st_mode),dir_fd=directory)
    try:
     actual=b''
     while True:
      chunk=os.read(oldfd,65536)
      if not chunk:break
      actual+=chunk
      if len(actual)>1048576:fail()
     if actual!=old:fail()
     os.fchown(fd,oldstat.st_uid,oldstat.st_gid);os.fchmod(fd,stat.S_IMODE(oldstat.st_mode))
     for attr in os.listxattr(oldfd):os.setxattr(fd,attr,os.getxattr(oldfd,attr))
     view=memoryview(candidate)
     while view:
      n=os.write(fd,view)
      if n<=0:fail()
      view=view[n:]
     os.fsync(fd)
    finally:os.close(oldfd);os.close(fd)
    current=os.stat(name,dir_fd=directory,follow_symlinks=False)
    if (current.st_dev,current.st_ino)!=(oldstat.st_dev,oldstat.st_ino):fail()
    os.replace(temp,name,src_dir_fd=directory,dst_dir_fd=directory);os.fsync(directory)
   finally:os.close(directory)
   cmd(['/usr/sbin/nginx','-t']);cmd(['/usr/sbin/nginx','-s','reload'])
   output=cmd(['/usr/bin/curl','--silent','--show-error','--noproxy','*','--max-time','12','--resolve',config['hostname']+':443:127.0.0.1','--output','/dev/null','--dump-header','-','https://'+config['hostname']+'/'],32768,15).decode('iso-8859-1').splitlines()
   markers=[x.split(':',1)[1].strip() for x in output if ':' in x and x.split(':',1)[0].lower()=='x-reader-cutover'];statuses=[x for x in output if x.startswith('HTTP/')]
   if markers!=[config['trafficToken']] or not statuses or not re.match(r'^HTTP/\S+ [23]\d\d(?: |$)',statuses[-1]):fail()
   if freeze.require_reader_source_frozen()['generation']!=frozen['generation'] or source.observe_candidate(web_id,pg_id,True)['policy']['source']['generation']!=frozen['generation']:fail()
   write_record(journal,'04-complete.json',{'format':'reader-traffic-switched/1','webContainerId':web_id,'postgresContainerId':pg_id,'nginxSha256':hash_(candidate),'sourceLockRetained':True})
   print(json.dumps({'format':'reader-traffic-switched/1','webContainerId':web_id,'postgresContainerId':pg_id,'nginxSha256':hash_(candidate),'sourceLockRetained':True,'ownerClaimArmed':True},separators=(',',':')))
  finally:os.close(journal)
 finally:os.close(parent)
if __name__=='__main__':
 try:
  for path in ('/','/usr','/usr/local','/usr/local/lib','/usr/local/lib/reader-workbench'):
   st=os.lstat(path)
   if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or st.st_mode&0o7022:fail()
  sys.path.insert(0,'/usr/local/lib/reader-workbench')
  import host_retirement_control
  with host_retirement_control.Guard():main()
 except Exception:sys.stderr.write('Traffic switch refused; preserve journal and inspect.\n');sys.exit(1)
