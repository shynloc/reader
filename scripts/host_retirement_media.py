"""Narrow evidence for an interrupted, pre-alias media fence; no mount mutation."""
import hashlib,json,os,re,stat
import host_fresh_media_volume as fresh
import host_hba_backup as backup
import host_media_attestation as attest
import host_media_quarantine as media
import host_production_runner as runner
import host_quarantine_approval as approval
import host_writer_quarantine as writer

def fail():raise RuntimeError('Partial media isolation cannot be retired safely.')
def sha(raw):return hashlib.sha256(raw).hexdigest()
def _alias():
 alias=runner._MEDIA_WRITE_ALIAS;parent=os.path.dirname(alias)
 if media._has_exact_mount(parent) or media._has_exact_mount(alias):fail()
 with open('/proc/self/mountinfo','rt',encoding='ascii') as stream:data=stream.read(1048577)
 if len(data)>1048576:fail()
 for line in data.splitlines():
  parts=line.split(' ')
  if len(parts)<10 or '-' not in parts:fail()
  point=re.sub(r'\\([0-7]{3})',lambda m:chr(int(m.group(1),8)),parts[4])
  if point.startswith(parent+'/'):fail()
 ids=[]
 for path in (parent,alias):
  fd=media._open_root_controlled_path(path)
  try:
   st=backup._dir(fd,True)
   if sorted(os.listdir(fd))!=([] if path==alias else ['volume']):fail()
   if backup._id(os.stat(path,follow_symlinks=False))!=backup._id(st):fail()
   ids.append({'device':str(st.st_dev),'inode':str(st.st_ino)})
  finally:os.close(fd)
 return ids
def _consumed_media_approval(wp,writer_sha,media_sha):
 raw=approval._read_file('media-fence-approval.json',0o600,8192);value=json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
 keys={'format','scope','generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256','nonce','issuedAtMs','expiresAtMs','signature'}
 if type(value) is not dict or set(value)!=keys or value['format']!='reader-host-quarantine-review/1' or value['scope']!='media-fence' or value['generation']!=wp['generation'] or value['writerPolicySha256']!=writer_sha or value['pgPolicySha256']!=media_sha or value['ownerPublicKeySha256']!=wp['ownerPublicKeySha256'] or type(value['nonce']) is not str or not re.fullmatch(r'[a-f0-9]{64}',value['nonce']) or type(value['issuedAtMs']) is not int or type(value['expiresAtMs']) is not int or not 0<value['expiresAtMs']-value['issuedAtMs']<=900000:fail()
 pub=approval._read_file('owner-key.der',0o644,44)
 if sha(pub)!=wp['ownerPublicKeySha256']:fail()
 sig=attest._signature(value['signature']);body=approval._DOMAIN+approval._canonical({k:v for k,v in value.items() if k!='signature'});approval._signature(body,sig,pub)
 replay=approval._ReplayStore()
 try:records,_,_,_=replay.read_all(wp['ownerPublicKeySha256'])
 finally:replay.close()
 matches=[x for x in records if x['scope']=='media-fence' and x['nonce']==value['nonce'] and x['reviewSha256']==sha(body+sig) and value['issuedAtMs']<=x['observedAtMs']<value['expiresAtMs']]
 if len(matches)!=1:fail()
def observe(wp,writer_sha,config,runner_sha):
 policy,p_hash=fresh._policy();mp,m_hash=media._policy()
 if policy['format']!='reader-fresh-media-policy/2' or policy['generation']!=wp['generation'] or policy['ownerPublicKeySha256']!=wp['ownerPublicKeySha256'] or policy['sourceSha256']!=config['sourceSha256'] or mp['generation']!=wp['generation'] or mp['runnerPolicySha256']!=runner_sha or mp['volumeName']!=config['mediaVolume'] or policy['volumeName']!=mp['volumeName'] or mp['mediaPath']!='/var/lib/docker/volumes/'+mp['volumeName']+'/_data':fail()
 journal=fresh._Journal()
 try:
  if sorted(os.listdir(journal.directory))!=['.lock','created.json','intent.json']:fail()
  intent=journal.read('intent.json');created=journal.read('created.json')
 finally:journal.close()
 if intent.get('format')!='reader-fresh-media-intent/1' or intent.get('generation')!=wp['generation'] or intent.get('policySha256')!=p_hash or intent.get('volumeName')!=policy['volumeName'] or created.get('format')!='reader-fresh-media-created/2' or created.get('initiallyEmpty') is not True or created.get('intentSha256')!=sha(fresh._canonical(intent)) or created.get('mediaDevice')!=mp['mediaDevice'] or created.get('mediaInode')!=mp['mediaInode']:fail()
 fresh._approved_review(policy,p_hash,intent['reviewNonce'],intent['reviewSha256']);_consumed_media_approval(wp,writer_sha,m_hash)
 path=fresh._volume(policy['volumeName'],intent['volumeNonce']);storage=created['storage'];fresh._private_filesystem_check(policy,path,storage)
 def read_intent():
  d=media._open_root_controlled_path('/var/lib/reader-workbench/media-fence')
  try:
   if sorted(os.listdir(d))!=['.lock','intent.json']:fail()
   fd=os.open('intent.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=d)
   try:st=backup._file(fd,0o600);return json.loads(backup._read(fd,st).decode('ascii'),object_pairs_hook=writer._unique)
   finally:os.close(fd)
  finally:os.close(d)
 if read_intent()!={'format':'reader-host-media-fence-intent/1','generation':wp['generation'],'policySha256':m_hash,'runnerPolicySha256':runner_sha,'mediaDevice':mp['mediaDevice'],'mediaInode':mp['mediaInode']}:fail()
 retained={'policy':policy,'volumeNonce':intent['volumeNonce'],'storage':storage,'mediaDevice':mp['mediaDevice'],'mediaInode':mp['mediaInode'],'mediaUid':mp['mediaUid'],'mediaGid':mp['mediaGid'],'aliasIdentities':_alias()}
 verify(retained)
 return retained
def verify(retained):
 p=retained['policy'];path=fresh._volume(p['volumeName'],retained['volumeNonce']);fresh._private_filesystem_check(p,path,retained['storage'])
 with open('/proc/self/mountinfo','rt',encoding='ascii') as stream:mountinfo=stream.read(1048577)
 if len(mountinfo)>1048576:fail()
 rows=[]
 for line in mountinfo.splitlines():
  parts=line.split(' ')
  if len(parts)<10 or '-' not in parts:fail()
  point=re.sub(r'\\([0-7]{3})',lambda m:chr(int(m.group(1),8)),parts[4])
  if point==path:rows.append(parts)
 if len(rows)!=1:fail()
 fd=media._open_root_controlled_path(path)
 try:
  st=os.fstat(fd)
  if not stat.S_ISDIR(st.st_mode) or str(st.st_dev)!=retained['mediaDevice'] or str(st.st_ino)!=retained['mediaInode'] or st.st_uid!=retained['mediaUid'] or st.st_gid!=retained['mediaGid'] or stat.S_IMODE(st.st_mode)!=0o700 or os.statvfs(path).f_flag&os.ST_RDONLY:fail()
  if backup._id(os.stat(path,follow_symlinks=False))!=backup._id(st):fail()
 finally:os.close(fd)
 if _alias()!=retained['aliasIdentities']:fail()
