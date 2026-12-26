"""Strict, Owner-reviewed early recovery after source freeze and before holder.

Never runs on import. It is refused once any maintenance/runner/traffic intent
exists, and retains every source dump and journal. No cloned data is merged.
"""
import datetime,fcntl,hashlib,json,os,re,select,signal,sqlite3,stat,subprocess,time
import host_clone_pg_import as clone
import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_media_quarantine as paths
import host_quarantine_approval as approval
import host_reader_restart_window as restart
import host_reader_source_freeze as freeze
import host_release_peer as peer
import host_source_release as source
import host_writer_quarantine as writer
import host_network_quarantine as network
import host_container_hba_snapshot as pg_snapshot
import host_container_hba_control as pg_control

_ROOT='/var/lib/reader-workbench'
_JOURNALS=('maintenance-journal','fence-lifetime','network-fence','pg-fence','pg-container-fence','media-fence','production-runner','runner-session')
_JOURNAL_CONTENTS={'maintenance-journal':['.lock','00000001.json'],'fence-lifetime':['.lock','intent.json','stopped.json'],'network-fence':['.lock','installed.json','intent.json'],'pg-fence':['.lock'],'pg-container-fence':['.lock','drained.json','installed.json','intent.json','original-xattrs.json','original.hba','reloaded.json'],'media-fence':['.lock'],'production-runner':['.lock'],'runner-session':['.lock']}
_TABLES=('topics','digests','digest_items','generation_runs','page_views','page_dwells')
_SEQUENCES=tuple(x+'_id_seq' for x in _TABLES)
def fail():raise RuntimeError('Early recovery refused; retain the live source and all evidence.')
def canonical(v):return (json.dumps(v,sort_keys=True,separators=(',',':'),ensure_ascii=True)+'\n').encode('ascii')
def sha(v):return hashlib.sha256(v).hexdigest()
def file(path,limit=131072):
 parent=paths._open_root_controlled_path(os.path.dirname(path));name=os.path.basename(path)
 try:
  fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=parent)
  try:
   st=os.fstat(fd)
   if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or st.st_nlink!=1 or st.st_mode&0o022 or not 0<st.st_size<=limit or not backup._known_xattrs(fd):fail()
   raw=backup._read(fd,st)
   if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat(name,dir_fd=parent,follow_symlinks=False))!=backup._content_id(st):fail()
   return raw,st
  finally:os.close(fd)
 finally:os.close(parent)
def journal_locks():
 opened=[]
 try:
  for name in _JOURNALS:
   d=paths._open_root_controlled_path(_ROOT+'/'+name);opened.append(d);backup._dir(d,True)
   lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=d);opened.append(lock);backup._file(lock,0o600,True);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
   if sorted(os.listdir(d))!=sorted(_JOURNAL_CONTENTS[name]):fail()
  root=paths._open_root_controlled_path(_ROOT);opened.append(root);backup._dir(root)
  try:os.stat('early-recovery',dir_fd=root,follow_symlinks=False)
  except FileNotFoundError:pass
  else:fail()
  for name in ('traffic-switch','cutover-release','source-release'):
   try:os.stat(name,dir_fd=root,follow_symlinks=False)
   except FileNotFoundError:continue
   d=paths._open_root_controlled_path(_ROOT+'/'+name);opened.append(d);backup._dir(d,True)
   lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=d);opened.append(lock);backup._file(lock,0o600,True);fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
   if os.listdir(d)!=['.lock']:fail()
  return opened
 except BaseException:
  for fd in reversed(opened):os.close(fd)
  raise
def query_digest(container,table):
 docker._socket();writer._binary('/usr/bin/docker')
 sql="SET TIME ZONE 'UTC'; COPY (SELECT pg_catalog.to_jsonb(t)::text FROM public.\""+table+"\" t ORDER BY t.id) TO STDOUT"
 args=['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null','exec','--user','70:70','--env','PGHOST=/var/run/postgresql','--env','PGUSER=reader','--env','PGDATABASE=reader',container,'/usr/local/bin/psql','-XqAt','--set','ON_ERROR_STOP=1','--command',sql]
 r=subprocess.run(args,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=90,check=False,env={'PATH':'/usr/bin:/bin','LANG':'C','LC_ALL':'C','DOCKER_CONFIG':'/dev/null'})
 if r.returncode!=0 or len(r.stdout)>128*1024*1024:fail()
 return sha(r.stdout)
def sequences(container):
 sql=" UNION ALL ".join("SELECT '"+s+":' || last_value::text || ':' || is_called::text FROM public.\""+s+"\"" for s in _SEQUENCES)
 return sha(clone._query(container,sql).encode('ascii'))
def partial_fences(frozen,clone_facts,verified_pg_policy):
 wp,writer_sha=writer._policy();np,network_sha=network._policy();pp,pg_sha,pg_writer_sha=verified_pg_policy
 raw=approval._read_file('pg-container.json',0o600,8192)
 if sha(raw)!=pg_sha or json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)!=pp:fail()
 if wp['generation']!=frozen['generation'] or np['generation']!=wp['generation'] or pp['generation']!=wp['generation'] or pg_writer_sha!=writer_sha or np['postgresPolicySha256']!=pg_sha or wp['pgFencePolicySha256']!=pg_sha or pp['containerId']!=clone_facts['containerId'] or pp['containerId']==frozen['sourceContainerId']:fail()
 def record(directory,name):return json.loads(file(_ROOT+'/'+directory+'/'+name,16384)[0].decode('ascii'),object_pairs_hook=writer._unique)
 genesis=record('maintenance-journal','00000001.json')
 if genesis!={'version':1,'sequence':1,'generation':wp['generation'],'state':'PREPARING','previous':'0'*64,'evidence':writer_sha}:fail()
 holder_raw,_=file(_ROOT+'/fence-lifetime/intent.json',16384);holder=json.loads(holder_raw.decode('ascii'),object_pairs_hook=writer._unique);stopped=record('fence-lifetime','stopped.json')
 if holder.get('format')!='reader-host-fence-holder-intent/1' or holder.get('generation')!=wp['generation'] or holder.get('writerPolicySha256')!=writer_sha or holder.get('ownerPublicKeySha256')!=wp['ownerPublicKeySha256'] or stopped!={'format':'reader-host-fence-holder-stopped/1','generation':wp['generation'],'intentSha256':sha(holder_raw),'requiresManualReview':True}:fail()
 ni=record('network-fence','intent.json');nd=record('network-fence','installed.json');rules_sha=sha(network._rules(np))
 if ni!={'format':'reader-host-network-fence-intent/1','generation':wp['generation'],'policySha256':network_sha,'writerPolicySha256':writer_sha,'nftRulesSha256':rules_sha,'postgresIPv4':np['postgresIPv4'],'runnerIPv4':np['runnerIPv4'],'runnerIngressInterface':np['runnerIngressInterface']} or nd!={'format':'reader-host-network-fence-installed/1','generation':wp['generation'],'policySha256':network_sha,'nftRulesSha256':rules_sha}:fail()
 original_networks=json.loads(docker._exec(['container','inspect','--format','{{json .NetworkSettings.Networks}}',frozen['sourceContainerId']]),object_pairs_hook=writer._unique)
 if type(original_networks) is not dict or any(type(v) is dict and v.get('IPAddress')==np['postgresIPv4'] for v in original_networks.values()):fail()
 pg_intent=record('pg-container-fence','intent.json');installed=record('pg-container-fence','installed.json');reloaded=record('pg-container-fence','reloaded.json');drained=record('pg-container-fence','drained.json');fence_sha=sha(pg_control._hba(pp))
 if pg_intent!={'format':'reader-container-pg-fence-intent/1','generation':wp['generation'],'policySha256':pg_sha,'writerPolicySha256':writer_sha,'originalHbaSha256':pp['hbaSha256'],'quarantineHbaSha256':fence_sha,'containerId':pp['containerId'],'serverPid':pp['serverPid']} or installed!={'format':'reader-container-pg-fence-installed/1','hbaSha256':fence_sha} or reloaded.get('format')!='reader-container-pg-fence-reloaded/1' or reloaded.get('hbaSha256')!=fence_sha or drained.get('format')!='reader-container-pg-fence-drained/1' or drained.get('hbaSha256')!=fence_sha:fail()
 from host_cutover_release import _saved
 if sha(_saved('original.hba'))!=pp['hbaSha256']:fail()
 directory=paths._open_root_controlled_path(pg_snapshot._container(pp))
 try:
  fd=os.open('pg_hba.conf',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=directory)
  try:
   st=os.fstat(fd)
   if st.st_uid!=pp['hbaUid'] or st.st_gid!=pp['hbaGid'] or stat.S_IMODE(st.st_mode)!=pp['hbaMode'] or st.st_nlink!=1 or pg_control._read(fd,st.st_size)!=pg_control._hba(pp):fail()
  finally:os.close(fd)
 finally:os.close(directory)
 nft=network._nft(['-j','list','table','inet',network._TABLE])
 return {'writerPolicySha256':writer_sha,'networkPolicySha256':network_sha,'clonePgPolicySha256':pg_sha,'networkTableSha256':sha(nft),'cloneFenceHbaSha256':fence_sha,'cloneIsolationRetained':True}
def job_state(pause_path,backup_path):
 if not re.fullmatch(r'/root/reader-workbench-cutover-[a-f0-9]{32}/hermes-pause-window\.json',pause_path) or backup_path!=os.path.dirname(pause_path)+'/hermes-jobs-before-pause.json':fail()
 paused_raw,_=file(pause_path,16384);before_raw,_=file(backup_path,1024*1024)
 p=json.loads(paused_raw.decode('utf8'),object_pairs_hook=writer._unique);old=json.loads(before_raw.decode('utf8'),object_pairs_hook=writer._unique)
 current_raw,_=file('/root/.hermes/cron/jobs.json',1024*1024);current=json.loads(current_raw.decode('utf8'),object_pairs_hook=writer._unique)
 if type(p) is not dict or set(p)!={'before','after','jobId'} or type(p.get('jobId')) is not str or not re.fullmatch(r'[a-f0-9]{12}',p['jobId']) or p['before'].get('enabled') is not True or p['before'].get('state')!='scheduled' or p['after'].get('enabled') is not False or p['after'].get('state')!='paused':fail()
 def find(v):
  rows=v.get('jobs') if type(v) is dict else None
  if type(rows) is not list:fail()
  matches=[x for x in rows if type(x) is dict and x.get('id')==p['jobId']]
  if len(matches)!=1:fail()
  return matches[0]
 a=find(old);b=find(current)
 dynamic={'enabled','state','paused_at','paused_reason','next_run_at','fire_claim','last_run_at','last_status','last_error','last_delivery_error','last_dispatch','failure_streak','monitor_state'}
 if a.get('enabled') is not True or b.get('enabled') is not False or b.get('state')!='paused' or b.get('fire_claim') is not None or {k:v for k,v in a.items() if k not in dynamic}!={k:v for k,v in b.items() if k not in dynamic}:fail()
 db=sqlite3.connect('file:/root/.hermes/cron/executions.db?mode=ro',uri=True)
 try:
  if db.execute('SELECT count(*) FROM executions WHERE job_id=? AND finished_at IS NULL',(p['jobId'],)).fetchone()[0]!=0:fail()
 finally:db.close()
 return {'jobId':p['jobId'],'pauseRecordSha256':sha(paused_raw),'beforeJobsSha256':sha(before_raw)}
def _observe(expected_nginx,pause_path,backup_path,verified_pg_policy):
 if type(expected_nginx) is not str or not re.fullmatch(r'[a-f0-9]{64}',expected_nginx):fail()
 policy,window_sha=restart._policy();j=restart._Journal()
 try:
  if sorted(os.listdir(j.directory))!=['.lock','held.json','intent.json'] or j.read('intent.json')!={'format':'reader-restart-window-intent/1','policySha256':window_sha,'web':policy['web']} or j.read('held.json')!={'format':'reader-restart-window-held/1','policySha256':window_sha,'webId':policy['web']['id']}:fail()
  _,web=restart._inspect(False)
  if any(web[k]!=policy['web'][k] for k in ('id','name','image')) or web['restart']!={'Name':'no','MaximumRetryCount':0}:fail()
 finally:j.close()
 frozen=freeze.require_reader_source_frozen();sp,_=freeze._policy();pg=clone.require_completed_reader_clone();runner,_sha,_wp,_=__import__('host_production_runner')._config()
 if frozen['generation']!=policy['generation'] or frozen['sourceContainerId']!=policy['sourceContainerId']:fail()
 if _wp['services'] or len(_wp['containers'])!=1 or _wp['containers'][0]['id']!=policy['web']['id'] or _wp['containers'][0]['image']!=policy['web']['image'] or _wp['containers'][0]['name']!=policy['web']['name']:fail()
 fences=partial_fences(frozen,pg,verified_pg_policy)
 runner_state=json.loads(docker._exec(['container','inspect','--format','{{json .State}}',runner['runnerId']]),object_pairs_hook=writer._unique)
 if runner_state.get('Running') is not False or runner_state.get('StartedAt') not in ('0001-01-01T00:00:00Z',''):fail()
 clone._reader_relations(pg['containerId'])
 nginx,_=file('/etc/nginx/conf.d/reader.example.com.conf');
 if sha(nginx)!=expected_nginx or b'proxy_pass http://127.0.0.1:5588;' not in nginx or b'X-Reader-Cutover' in nginx:fail()
 hba,_,_=source._hba_snapshot(sp);hba_path='/var/lib/docker/volumes/'+sp['sourceVolumeName']+'/_data/pg_hba.conf';hba_stat=os.stat(hba_path,follow_symlinks=False)
 frozen_at=datetime.datetime.fromisoformat(frozen['freezeStartedAt'].replace('Z','+00:00')).timestamp()
 if hba_stat.st_ctime_ns>=int(frozen_at*1_000_000_000) or clone._query(sp['sourceContainerId'],'SELECT count(*) FROM pg_catalog.pg_hba_file_rules WHERE error IS NOT NULL')!='0':fail()
 active="SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE pid<>pg_catalog.pg_backend_pid() AND backend_type IN ('client backend','walsender')"
 if clone._query(pg['containerId'],active)!='0':fail()
 table_hashes={}
 for table in _TABLES:
  one=query_digest(sp['sourceContainerId'],table);two=query_digest(pg['containerId'],table)
  if one!=two:fail()
  table_hashes[table]=one
 sequence=sequences(sp['sourceContainerId'])
 if sequence!=sequences(pg['containerId']):fail()
 jobs=job_state(pause_path,backup_path);again=freeze.require_reader_source_frozen()
 stable=('generation','sourceContainerId','databaseOid','systemIdentifier','snapshotId','freezeStartedAt','sourceDumpSha256','sourceDumpBytes','liveBackendPid','liveBackendStartEpochMicros','holderPid','holderStartTicks')
 if any(frozen[k]!=again[k] for k in stable):fail()
 return {'format':'reader-early-recovery-policy/1','generation':policy['generation'],'windowPolicySha256':window_sha,'ownerPublicKeySha256':policy['ownerPublicKeySha256'],'source':{k:frozen[k] for k in stable},'cloneContainerId':pg['containerId'],'cloneVolumeName':pg['volumeName'],'web':policy['web'],'nginxOriginalSha256':expected_nginx,'sourceHbaSha256':hba['sha256'],'tableSha256':table_hashes,'sequenceSha256':sequence,'fences':fences,'hermes':jobs,'pausePath':pause_path,'backupPath':backup_path}
def observe(expected_nginx,pause_path,backup_path):
 peer._host_namespace();backup._security_visibility();verified_pg_policy=pg_snapshot._policy();locks=journal_locks()
 try:return {'format':'reader-early-recovery-candidate/1','policy':_observe(expected_nginx,pause_path,backup_path,verified_pg_policy),'authorizationGranted':False}
 finally:
  for fd in reversed(locks):os.close(fd)
def execute():
 peer._host_namespace();backup._security_visibility();raw=approval._read_file('early-recovery.json',0o600,16384);policy=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
 if type(policy) is not dict or policy.get('format')!='reader-early-recovery-policy/1':fail()
 verified_pg_policy=pg_snapshot._policy();locks=journal_locks();window=None;pidfd=None;record_dir=None
 try:
  if _observe(policy['nginxOriginalSha256'],policy['pausePath'],policy['backupPath'],verified_pg_policy)!=policy:fail()
  approval.consume_host_approval('restart-restore',policy['generation'],policy['windowPolicySha256'],sha(raw),policy['ownerPublicKeySha256'])
  if approval._read_file('early-recovery.json',0o600,16384)!=raw or _observe(policy['nginxOriginalSha256'],policy['pausePath'],policy['backupPath'],verified_pg_policy)!=policy:fail()
  parent=paths._open_root_controlled_path(_ROOT)
  try:
   os.mkdir('early-recovery',0o700,dir_fd=parent);os.fsync(parent);record_dir=os.open('early-recovery',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=parent)
  finally:os.close(parent)
  def checkpoint(name,value):
   data=canonical(value);fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=record_dir)
   try:
    view=memoryview(data)
    while view:
     n=os.write(fd,view)
     if n<=0:fail()
     view=view[n:]
    os.fsync(fd)
   finally:os.close(fd)
   os.fsync(record_dir)
  checkpoint('00-intent.json',{'format':'reader-early-recovery-intent/1','policySha256':sha(raw),'generation':policy['generation']})
  window=restart._Journal();window.write('restore-intent.json',{'format':'reader-restart-restore-intent/1','policySha256':policy['windowPolicySha256'],'webId':policy['web']['id']})
  docker._exec(['container','stop','--time','30',policy['cloneContainerId']]);st=json.loads(docker._exec(['container','inspect','--format','{{json .State.Running}}',policy['cloneContainerId']]));
  if st is not False:fail()
  checkpoint('01-clone-stopped.json',{'containerId':policy['cloneContainerId']})
  src=policy['source'];pidfd=os.pidfd_open(src['holderPid'],0)
  if str(peer._start_ticks(src['holderPid']))!=src['holderStartTicks'] or select.select([pidfd],[],[],0)[0]:fail()
  signal.pidfd_send_signal(pidfd,signal.SIGTERM)
  if not select.select([pidfd],[],[],30)[0]:fail()
  sql="SELECT count(*)::text FROM pg_catalog.pg_stat_activity WHERE pid="+str(src['liveBackendPid'])+" AND (extract(epoch from backend_start)*1000000)::numeric(30,0)::text='"+src['liveBackendStartEpochMicros']+"'"
  if clone._query(src['sourceContainerId'],sql)!='0':fail()
  checkpoint('02-source-unlocked.json',{'sourceContainerId':src['sourceContainerId'],'oldBackendPid':src['liveBackendPid']})
  if sha(file('/etc/nginx/conf.d/reader.example.com.conf')[0])!=policy['nginxOriginalSha256']:fail()
  _,web=restart._inspect(False)
  if any(web[k]!=policy['web'][k] for k in ('id','name','image')) or web['restart']!={'Name':'no','MaximumRetryCount':0}:fail()
  rp=policy['web']['restart'];arg=rp['Name']+(':'+str(rp['MaximumRetryCount']) if rp['Name']=='on-failure' and rp['MaximumRetryCount'] else '')
  docker._exec(['container','update','--restart='+arg,web['id']]);
  if restart._inspect(False)[1]!=policy['web']:fail()
  docker._exec(['container','start',web['id']]);
  if restart._inspect(True)[1]!=policy['web']:fail()
  window.write('restored.json',{'format':'reader-restart-restored/1','policySha256':policy['windowPolicySha256'],'webId':web['id']})
  checkpoint('03-web-restored.json',{'webId':web['id']})
  deadline=time.monotonic()+120
  while True:
   health=subprocess.run(['/usr/bin/curl','--silent','--show-error','--noproxy','*','--max-time','5','--fail','http://127.0.0.1:5588/api/health'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=8,check=False)
   if health.returncode==0:
    try:body=json.loads(health.stdout.decode('utf8'),object_pairs_hook=writer._unique)
    except (UnicodeError,ValueError):body=None
    if type(body) is dict and body.get('ok') is True:break
   if time.monotonic()>=deadline:fail()
   time.sleep(2)
  if job_state(policy['pausePath'],policy['backupPath'])!=policy['hermes']:fail()
  result=subprocess.run(['/usr/local/bin/hermes','cron','resume',policy['hermes']['jobId']],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=60,check=False,env={'PATH':'/usr/local/bin:/usr/bin:/bin','HOME':'/root','USER':'root','LANG':'C','LC_ALL':'C'})
  if result.returncode!=0:fail()
  current=json.loads(file('/root/.hermes/cron/jobs.json',1024*1024)[0].decode('utf8'),object_pairs_hook=writer._unique);jobs=[x for x in current.get('jobs',[]) if x.get('id')==policy['hermes']['jobId']]
  if len(jobs)!=1 or jobs[0].get('enabled') is not True or jobs[0].get('state')!='scheduled':fail()
  checkpoint('04-complete.json',{'format':'reader-early-recovery-complete/1','hermesJobId':policy['hermes']['jobId'],'sourceDumpRetained':True})
  return {'format':'reader-early-recovery-complete/1','oldWebStarted':True,'sourceLockReleased':True,'cloneStopped':True,'hermesResumed':True,'trafficChanged':False,'sourceDumpRetained':True}
 finally:
  if pidfd is not None:os.close(pidfd)
  if window is not None:window.close()
  if record_dir is not None:os.close(record_dir)
  for fd in reversed(locks):os.close(fd)
