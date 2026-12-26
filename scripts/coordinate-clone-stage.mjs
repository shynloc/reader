/** One live clone stage over a pinned SSH alias. No private key is read by this
 * process or sent over SSH: only local signers receive it on FD 3. The remote
 * holder remains one process throughout; each remote input is created once.
 * This does not recover or retry an interrupted stage. */
import {spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {openSync,closeSync,readFileSync,readSync,statSync,lstatSync,fstatSync,mkdirSync,writeFileSync,realpathSync} from 'node:fs';
import {resolve,join,dirname,basename} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {inspectFinalSourceHeader} from './inspect-final-source-header.mjs';

const fail = message => { throw new Error(message); };
const hash = data => createHash('sha256').update(data).digest('hex');
const compact = value => Buffer.from(JSON.stringify(value)+'\n');
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMDRIVE|PROGRAMDATA|ALLUSERSPROFILE|PROGRAMFILES|SSH_AUTH_SOCK|HOME)$/i.test(k)));
const hex = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value) && !/^0+$/.test(value);
const object = value => value && typeof value==='object' && !Array.isArray(value);
const readJson = path => JSON.parse(readFileSync(path,'utf8'));
const quote = value => "'"+value.replaceAll("'","'\\''")+"'";
const remoteInstaller = String.raw`
import os,sys,stat,hashlib
targets={
 'profile-candidate-request.json':('/etc/reader-workbench',0,0),
 'host-attestation-request.json':('/etc/reader-workbench',0,0),
 'clone-gate.json':('/etc/reader-workbench',0,0),
 'clone-gate-approval.json':('/etc/reader-workbench',0,0),
 'production-runner-approval.json':('/etc/reader-workbench',0,0),
 'runner-input-review.json':('/etc/reader-workbench',0,0),
 'media-sign-request.json':('/etc/reader-workbench',0,0),
 'topic-observe-request.json':('/etc/reader-workbench',0,0),
 'topic-sign-request.json':('/etc/reader-workbench',0,0),
 'reconcile-observation-request.json':('/etc/reader-workbench',0,0),
 'cutover-release.json':('/etc/reader-workbench',0,0),
 'cutover-release-approval.json':('/etc/reader-workbench',0,0),
 'reader-freeze-approval.json':('/etc/reader-workbench',0,0),
 'restart-window.json':('/etc/reader-workbench',0,0),
 'restart-window-approval.json':('/etc/reader-workbench',0,0),
 'restart-restore-approval.json':('/etc/reader-workbench',0,0),
 'production-runner.json':('/etc/reader-workbench',0,0),
 'fresh-media.json':('/etc/reader-workbench',0,0),
 'fresh-media-approval.json':('/etc/reader-workbench',0,0),
 'fresh-pg.json':('/etc/reader-workbench',0,0),
 'fresh-pg-approval.json':('/etc/reader-workbench',0,0),
 'pg-import-approval.json':('/etc/reader-workbench',0,0),
 'postclone-observe-request.json':('/etc/reader-workbench',0,0),
 'media-observation.json':('/etc/reader-workbench',0,0),
 'quarantine.json':('/etc/reader-workbench',0,0),
 'runner-binding.json':('/etc/reader-workbench',0,0),
 'pg-container.json':('/etc/reader-workbench',0,0),
 'media-fence.json':('/etc/reader-workbench',0,0),
 'network-fence.json':('/etc/reader-workbench',0,0),
 'writer-approval.json':('/etc/reader-workbench',0,0),
 'postgres-approval.json':('/etc/reader-workbench',0,0),
 'network-fence-approval.json':('/etc/reader-workbench',0,0),
 'media-fence-approval.json':('/etc/reader-workbench',0,0),
 'state-provision-approval.json':('/etc/reader-workbench',0,0),
 'fence-holder-approval.json':('/etc/reader-workbench',0,0),
 'envelope.json':('/var/lib/reader-workbench/production-input',100,101)}
if os.geteuid()!=0 or len(sys.argv)!=2 or sys.argv[1] not in targets: raise RuntimeError('invalid target')
name=sys.argv[1];path,uid,gid=targets[name]; fds=[]
try:
 fd=os.open('/',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC);fds.append(fd)
 for component in path.strip('/').split('/'):
  fd=os.open(component,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=fd);fds.append(fd)
  st=os.fstat(fd)
  if st.st_uid!=0 or st.st_mode&0o022: raise RuntimeError('untrusted directory')
 data=sys.stdin.buffer.read(33554433)
 if not 0<len(data)<=33554432: raise RuntimeError('invalid input length')
 try: out=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=fd)
 except FileExistsError:
  # Only the two non-authorizing observation inputs may be reused after a
  # separately established pre-holder failure, and only byte-for-byte.
  if name not in ('media-observation.json','profile-candidate-request.json'): raise
  old=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=fd)
  try:
   s=os.fstat(old)
   if not stat.S_ISREG(s.st_mode) or (s.st_uid,s.st_gid,stat.S_IMODE(s.st_mode))!=(uid,gid,0o600) or s.st_nlink!=1 or s.st_size!=len(data):raise RuntimeError('existing observation invalid')
   prior=b''
   while len(prior)<s.st_size:
    chunk=os.read(old,s.st_size-len(prior))
    if not chunk:raise RuntimeError('existing observation truncated')
    prior+=chunk
   t=os.fstat(old);named=os.stat(name,dir_fd=fd,follow_symlinks=False)
   if prior!=data or (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)!=(t.st_dev,t.st_ino,t.st_size,t.st_mtime_ns,t.st_ctime_ns) or (named.st_dev,named.st_ino)!=(s.st_dev,s.st_ino):raise RuntimeError('existing observation differs')
  finally:os.close(old)
  print(hashlib.sha256(data).hexdigest(),flush=True);sys.exit(0)
 try:
  os.fchown(out,uid,gid);os.fchmod(out,0o600)
  view=memoryview(data)
  while view:
   n=os.write(out,view)
   if n<=0: raise RuntimeError('short write')
   view=view[n:]
  os.fsync(out)
 finally: os.close(out)
 os.fsync(fd);print(hashlib.sha256(data).hexdigest(),flush=True)
finally:
 for f in reversed(fds):os.close(f)
`;
const remoteMediaReader=String.raw`
import os,sys,stat,re
if os.geteuid()!=0 or len(sys.argv)!=2 or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',sys.argv[1]): raise RuntimeError('invalid operation')
path='/var/lib/reader-workbench/media-candidates';name='media-review-'+sys.argv[1]+'.json';fds=[]
try:
 fd=os.open('/',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC);fds.append(fd)
 for part in path.strip('/').split('/'):
  fd=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=fd);fds.append(fd);st=os.fstat(fd)
  if st.st_uid!=0 or st.st_mode&0o022: raise RuntimeError('untrusted directory')
 item=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=fd);fds.append(item);before=os.fstat(item)
 if not stat.S_ISREG(before.st_mode) or before.st_uid!=0 or before.st_gid!=0 or stat.S_IMODE(before.st_mode)!=0o600 or before.st_nlink!=1 or not 0<before.st_size<=33554432: raise RuntimeError('invalid candidate')
 chunks=[];remaining=before.st_size
 while remaining:
  chunk=os.read(item,min(1048576,remaining))
  if not chunk: raise RuntimeError('short read')
  chunks.append(chunk);remaining-=len(chunk)
 after=os.fstat(item);same=os.stat(name,dir_fd=fd,follow_symlinks=False)
 if (before.st_dev,before.st_ino,before.st_size,before.st_mtime_ns,before.st_ctime_ns)!=(after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns,after.st_ctime_ns) or (same.st_dev,same.st_ino)!=(before.st_dev,before.st_ino): raise RuntimeError('candidate changed')
 sys.stdout.buffer.write(b''.join(chunks));sys.stdout.buffer.flush()
finally:
 for f in reversed(fds):os.close(f)
`;

async function invoke(command,args,input,extra=[],timeout=30000,fdInputs={}){
 return await new Promise((resolvePromise,reject)=>{
  const child=spawn(command,args,{stdio:['pipe','pipe','pipe',...extra],windowsHide:true,env:cleanEnv()});let out=[],err=[],size=0;
  const timer=setTimeout(()=>{child.kill();reject(new Error('local or SSH subprocess timed out'));},timeout);
  child.on('error',error=>{clearTimeout(timer);reject(error);});
  child.stdout.on('data',b=>{size+=b.length;if(size>33554432){child.kill();return;}out.push(b);});
  child.stderr.on('data',b=>{if(Buffer.concat(err).length<8192)err.push(b);});
  child.on('close',code=>{clearTimeout(timer);if(code!==0||size>33554432)return reject(new Error('subprocess refused ('+code+'): '+Buffer.concat(err).toString('utf8').slice(0,1024)));resolvePromise(Buffer.concat(out));});
  child.stdin.end(input);
  for(const [fd,data] of Object.entries(fdInputs))child.stdio[Number(fd)].end(data);
 });
}
async function signer(script,args,input,key,additional=[]){
 const fd=openSync(key,'r');try{return JSON.parse((await invoke(process.execPath,[script,...args],compact(input),[fd,...additional])).toString('utf8'));}finally{closeSync(fd);}
}
async function unsigned(script,args,input,extra=[]){return JSON.parse((await invoke(process.execPath,[script,...args],compact(input),extra)).toString('utf8'));}

class Holder {
 constructor(alias,testProcess=null){
  this.process=testProcess||spawn('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',alias,'python3 -I /usr/local/lib/reader-workbench/host_quarantine_entry.py --operate-clone'],{stdio:['pipe','pipe','pipe'],windowsHide:true,env:cleanEnv()});
  this.lines=createInterface({input:this.process.stdout});this.pending=[];this.buffer=[];this.stderr='';this.lines.on('line',line=>{try{const value=JSON.parse(line),waiter=this.pending.shift();if(waiter)waiter.resolve(value);else this.buffer.push(value);}catch{this.abort();}});
  this.process.stderr.on('data',chunk=>{if(this.stderr.length<4096)this.stderr+=chunk.toString('utf8').slice(0,4096-this.stderr.length);});this.process.on('error',()=>this.abort());this.process.on('exit',()=>this.abort());
 }
 abort(){for(const waiter of this.pending.splice(0))waiter.reject(new Error('holder exited; preserve journal and reconcile manually'+(this.stderr?': '+this.stderr.trim():'')));}
 async read(timeout){
  if(this.buffer.length)return this.buffer.shift();
  if(this.process.exitCode!==null)fail('holder exited; preserve journal and reconcile manually'+(this.stderr?': '+this.stderr.trim():''));
  return await new Promise((resolvePromise,reject)=>{const timer=setTimeout(()=>{this.abort();reject(new Error('holder timed out; no retry'));},timeout);this.pending.push({resolve:v=>{clearTimeout(timer);resolvePromise(v);},reject:e=>{clearTimeout(timer);reject(e);}});});
 }
 async command(name,timeout=120000,challengeHandler=null){
  if(this.pending.length||this.process.exitCode!==null||!this.process.stdin.writable)fail('holder unavailable'+(this.stderr?': '+this.stderr.trim():''));
  if(this.buffer.length)fail('unexpected unsolicited holder response');
  this.process.stdin.write(name+'\n');
  let first=await this.read(timeout);
  if(name!=='launch')return first;
  if(first?.format==='reader-production-topic-write-challenge/1'){
   if(typeof challengeHandler!=='function')fail('unexpected topic write challenge');
   const decision=await challengeHandler(first);
   this.process.stdin.write(compact(decision));
   first=await this.read(timeout);
  }else if(challengeHandler)fail('expected topic challenge not received');
  // The host relays the runner's result before printing its own completion.
  const completion=await this.read(timeout);
  return {runnerResult:first,completion};
 }
 close(){this.process.stdin.end();}
}

async function install(alias,name,value){
 const data=Buffer.isBuffer(value)?value:compact(value);
 const result=await invoke('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',alias,'python3 -I -c '+quote(remoteInstaller)+' '+quote(name)],data);
 if(result.toString('ascii').trim()!==hash(data))fail('remote bytes mismatch');
}

function inputHash(path){
 if(lstatSync(path).isSymbolicLink())fail('source package must be a regular file');
 const fd=openSync(path,'r');try{const before=fstatSync(fd),h=createHash('sha256'),buf=Buffer.alloc(1024*1024);let n,total=0;
  while((n=readSync(fd,buf,0,buf.length,null))>0){total+=n;if(total>1024*1024*1024+32780)fail('source package too large');h.update(buf.subarray(0,n));}
  const after=fstatSync(fd);if(!before.isFile()||!total||before.size!==total||before.ino!==after.ino||before.mtimeMs!==after.mtimeMs||before.size!==after.size)fail('source package changed');
  return h.digest('hex');
 }finally{closeSync(fd);}
}

function preflight(c,requestOverride=null){
 const keys=['sshAlias','releaseDirectory','ownerKeyPath','ownerPublicKeyPath','hostPublicKeyPath','expectedOwnerSha256','expectedHostSha256','writerPolicyPath','runnerPolicyPath','sourcePackagePath','profileRequestPath','readerBaselinePath','mode','prepareExpectedSchemaSha256','mediaPlanPath','mediaInputs','archiveAfterSuccess','topic','mediaObservationPath'];
 if(!object(c)||Object.keys(c).length!==keys.length||!keys.every(k=>Object.hasOwn(c,k))||typeof c.sshAlias!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(c.sshAlias)||!['prepare','media'].includes(c.mode)||typeof c.archiveAfterSuccess!=='boolean')fail('invalid configuration');
 const release=resolve(c.releaseDirectory),key=c.ownerKeyPath,owner=readFileSync(c.ownerPublicKeyPath),host=readFileSync(c.hostPublicKeyPath);
 if(owner.length!==44||host.length!==44||!hex(c.expectedOwnerSha256)||!hex(c.expectedHostSha256)||hash(owner)!==c.expectedOwnerSha256||hash(host)!==c.expectedHostSha256||c.expectedOwnerSha256===c.expectedHostSha256)fail('public key pin mismatch');
 const manifest=readJson(join(release,'manifest.json'));
 if(manifest.format!=='reader-private-release-bundle/1'||!Array.isArray(manifest.outputs)||manifest.outputs.length<1||manifest.outputs.length>256)fail('invalid release bundle manifest');
 const seen=new Set();
 for(const item of manifest.outputs){
  if(!object(item)||Object.keys(item).sort().join(',')!=='path,sha256'||typeof item.path!=='string'||!/^((scripts|src)\/[A-Za-z0-9_./-]+\.js|package\.json)$/.test(item.path)||item.path.split('/').includes('..')||seen.has(item.path)||!hex(item.sha256))fail('invalid release bundle entry');
  seen.add(item.path);const path=join(release,...item.path.split('/'));if(lstatSync(path).isSymbolicLink()||!statSync(path).isFile()||hash(readFileSync(path))!==item.sha256)fail('release bundle changed');
 }
 const writerBytes=readFileSync(c.writerPolicyPath),runnerBytes=readFileSync(c.runnerPolicyPath),writer=JSON.parse(writerBytes),runner=JSON.parse(runnerBytes),request=requestOverride===null?readJson(c.profileRequestPath):requestOverride,baseline=c.readerBaselinePath===null?null:readJson(c.readerBaselinePath);
 if(!object(writer)||!object(runner)||writer.ownerPublicKeySha256!==c.expectedOwnerSha256||writer.generation!==runner.generation||writer.productionRunnerPolicySha256!==hash(runnerBytes)||!hex(writer.pgFencePolicySha256)||!hex(runner.sourceSha256)||!object(request)||request.format!=='reader-clone-profile-candidate-request/1'||inputHash(c.sourcePackagePath)!==runner.sourceSha256||lstatSync(key).isSymbolicLink()||!statSync(key).isFile())fail('reviewed policy mismatch');
 const mediaObservation=readJson(c.mediaObservationPath);
 if(!object(mediaObservation)||Object.keys(mediaObservation).sort().join(',')!=='format,generation,mediaDevice,mediaInode,mediaMode,mediaPath,sourceOperationId,volumeName,windowGeneration'||mediaObservation.format!=='reader-host-media-observation/1'||mediaObservation.generation!==writer.generation||mediaObservation.volumeName!==runner.mediaVolume||mediaObservation.sourceOperationId!=='')fail('media observation policy unavailable');
 const scripts={profile:join(release,'scripts','prepare-host-profile-review.js'),envelope:join(release,'scripts','prepare-production-envelope.js'),runner:join(release,'scripts','sign-runner-input-review.js'),host:fileURLToPath(new URL('./sign-host-quarantine-review.mjs',import.meta.url)),topic:fileURLToPath(new URL('./sign-topic-review.cjs',import.meta.url))};
 for(const p of Object.values(scripts))if(!statSync(p).isFile())fail('missing reviewed signer');
 if(c.mode==='media'){
  const fields=['migrationTimestamp','planReceiptSha256','restorePlanSha256','databaseBeforeSha256','databaseAfterSha256','intentSha256'];
  if(typeof c.mediaPlanPath!=='string'||!object(c.mediaInputs)||Object.keys(c.mediaInputs).length!==fields.length||!fields.every(k=>typeof c.mediaInputs[k]==='string'))fail('reviewed media data missing');
  readJson(c.mediaPlanPath);
 }else if(c.mediaPlanPath!==null||c.mediaInputs!==null)fail('unexpected media data');
 if(c.topic!==null){
  if(c.mode!=='media'||!object(c.topic)||Object.keys(c.topic).sort().join(',')!=='action,sourceOperationId'||
     !['sign','reconcile','prepare-execution','authorize-execution','execute-joint','execution-reconcile','commit-reconcile'].includes(c.topic.action)||
     typeof c.topic.sourceOperationId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(c.topic.sourceOperationId))fail('invalid topic stage');
  const requiredScope=['sign','reconcile'].includes(c.topic.action)?'read-only-plan':['prepare-execution','authorize-execution','execute-joint'].includes(c.topic.action)?'apply':'reconcile';
  if(request.operationScope!==requiredScope||requiredScope==='read-only-plan'&&request.planningKind!=='restore'||requiredScope==='reconcile'&&(request.checkpointKind!=='apply'||request.checkpointOperationId!==c.topic.sourceOperationId))fail('topic action does not match stage');
 }
 const publicInput={hostPublicKeySpkiBase64:host.toString('base64'),ownerPublicKeySpkiBase64:owner.toString('base64'),ownerPublicKeySha256:c.expectedOwnerSha256};
 return {key,release,writerBytes,runnerBytes,writer,runner,request,baseline,scripts,publicInput,mediaObservation};
}

function stageMediaObservation(mediaObservation,request){
 const perStageMedia={...mediaObservation,sourceOperationId:request.operationScope==='reconcile'?request.checkpointOperationId:''};
 if(request.operationScope==='reconcile'&&(typeof perStageMedia.sourceOperationId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(perStageMedia.sourceOperationId)))fail('media source operation unavailable');
 return perStageMedia;
}
function canonicalStateValue(value){
 if(value===null||typeof value==='boolean'||Number.isSafeInteger(value))return value;
 if(typeof value==='string'&&/^[\x20-\x7e]*$/.test(value))return value;
 if(Array.isArray(value))return value.map(canonicalStateValue);
 if(object(value))return Object.fromEntries(Object.keys(value).sort().map(key=>{
  if(!/^[\x20-\x7e]+$/.test(key)||['__proto__','prototype','constructor'].includes(key))fail('invalid state provision review');
  return [key,canonicalStateValue(value[key])];
 }));
 fail('invalid state provision review');
}
async function provisionReviewedState(holder,c,prepared){
 const candidate=await holder.command('observe-state-provision');
 if(!object(candidate)||Object.keys(candidate).sort().join(',')!=='authorizationGranted,format,generation,ownerPublicKeySha256,review,reviewSha256,stableTargetFingerprint,stateStoreId,writerPolicySha256'||candidate.format!=='reader-state-provision-candidate/1'||candidate.authorizationGranted!==false||candidate.generation!==prepared.writer.generation||candidate.writerPolicySha256!==hash(prepared.writerBytes)||candidate.ownerPublicKeySha256!==c.expectedOwnerSha256||!hex(candidate.reviewSha256)||!hex(candidate.stableTargetFingerprint)||typeof candidate.stateStoreId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(candidate.stateStoreId)||!object(candidate.review)||!object(candidate.review.facts)||candidate.review.facts.stateStoreId!==candidate.stateStoreId||hash(Buffer.concat([Buffer.from('reader-production-stable-target:v2\0','ascii'),Buffer.from(JSON.stringify(canonicalStateValue(candidate.review.facts)),'ascii')]))!==candidate.stableTargetFingerprint||hash(Buffer.from(JSON.stringify(canonicalStateValue(candidate.review)),'ascii'))!==candidate.reviewSha256)fail('state provision candidate unavailable or mismatched');
 const draft=await unsigned(prepared.scripts.host,['--prepare'],{scope:'state-provision',generation:candidate.generation,writerPolicySha256:candidate.writerPolicySha256,pgPolicySha256:candidate.reviewSha256,ownerPublicKeySha256:c.expectedOwnerSha256});
 const review=await signer(prepared.scripts.host,['--sign'],draft,prepared.key);
 await install(c.sshAlias,'state-provision-approval.json',review);
 const result=await holder.command('provision-state');
 const marker=JSON.stringify(canonicalStateValue({format:'reader-production-release-state-marker/2',stateStoreId:candidate.stateStoreId,stableTargetFingerprint:candidate.stableTargetFingerprint}))+'\n';
 if(!object(result)||result.format!=='reader-state-provisioned/1'||result.generation!==candidate.generation||result.stateStoreId!==candidate.stateStoreId||result.stableTargetFingerprint!==candidate.stableTargetFingerprint||result.markerSha256!==hash(Buffer.from(marker,'ascii'))||result.authorizationGranted!==false)fail('state provision result mismatched; preserve state');
 return result;
}
async function stage(c,holder,prepared,onArtifacts=()=>{}){
 const {key,release,writerBytes,runnerBytes,writer,runner,request,baseline,scripts,publicInput,mediaObservation}=prepared;
 const approval=async(scope,pgPolicySha256)=>{
  const draft=await unsigned(scripts.host,['--prepare'],{scope,generation:writer.generation,writerPolicySha256:hash(writerBytes),pgPolicySha256,ownerPublicKeySha256:c.expectedOwnerSha256});
  return await signer(scripts.host,['--sign'],draft,key);
 };
  const perStageMedia=stageMediaObservation(mediaObservation,request);
  await install(c.sshAlias,'media-observation.json',perStageMedia);
  await install(c.sshAlias,'profile-candidate-request.json',request);
  const result=await holder.command('observe-profile');
  if(result.format!=='reader-clone-profile-candidate/1'||result.authorizationGranted!==false||!object(result.profile))fail('profile candidate unavailable');
  const profile=result.profile;
  for(const [field,value] of Object.entries(request))if(field!=='format' && profile[field]!==value)fail('profile does not match requested '+field);
  if(profile.windowGeneration!==request.windowGeneration && Object.hasOwn(request,'windowGeneration'))fail('window changed');
  if(profile.imageId!==runner.runnerImage||profile.runnerContainerId!==runner.runnerId||profile.readerSourceFreezeGeneration!==writer.generation)fail('profile differs from reviewed runner');
  const checked=await unsigned(scripts.profile,['--assemble'],{fragments:[profile]});
  const hostRequest=await signer(scripts.profile,['--sign'],{profile,hostPublicKeySpkiBase64:publicInput.hostPublicKeySpkiBase64,ownerPublicKeySha256:c.expectedOwnerSha256},key);
  const gate={format:'reader-clone-gate-policy/1',generation:writer.generation,writerPolicySha256:hash(writerBytes),runnerPolicySha256:hash(runnerBytes),profileSha256:checked.profileSha256,sourceDumpSha256:profile.readerSourceDumpSha256,sourceFreezeGeneration:profile.readerSourceFreezeGeneration,windowGeneration:profile.windowGeneration,trustModel:'single-host-root-docker-pg-superuser-trusted'};
  if(!hex(gate.sourceDumpSha256))fail('source dump not observed');
  const gateBytes=compact(gate),gateReview=await approval('clone-gate',hash(gateBytes)),runnerReview=await approval('production-runner',writer.pgFencePolicySha256);
  await install(c.sshAlias,'host-attestation-request.json',hostRequest);await install(c.sshAlias,'clone-gate.json',gateBytes);
  await install(c.sshAlias,'clone-gate-approval.json',gateReview);await install(c.sshAlias,'production-runner-approval.json',runnerReview);
  const activated=await holder.command('activate-gate');if(activated.status!=='clone-fence-held'||activated.mayRelease!==false)fail('gate activation failed');
  const proof=await holder.command('sign-attestation');if(proof.format!=='reader-production-host-attestation/4'||proof.profileSha256!==checked.profileSha256)fail('host proof mismatch');
  let mediaPlan=null,mediaReview=null;
  if(c.mode==='media'){
   if(typeof c.mediaPlanPath!=='string'||!object(c.mediaInputs))fail('reviewed media data missing');mediaPlan=readJson(c.mediaPlanPath);
   const fields=['migrationTimestamp','planReceiptSha256','restorePlanSha256','databaseBeforeSha256','databaseAfterSha256','intentSha256'];
   if(Object.keys(c.mediaInputs).length!==fields.length||!fields.every(k=>typeof c.mediaInputs[k]==='string'))fail('media inputs incomplete');
   const draft=await unsigned(scripts.envelope,['--prepare-media'],{hostProfile:profile,hostAttestation:proof,ownerReview:hostRequest.ownerReview,...publicInput,mediaPlan,...c.mediaInputs});
   const signed=await signer(scripts.envelope,['--sign-media'],draft,key);
   await install(c.sshAlias,'media-sign-request.json',{format:'reader-host-media-sign-request/1',claim:draft.claim,ownerSignature:signed.signature});
   const hostSig=await holder.command('sign-media-review');if(hostSig.format!=='reader-host-media-signature/1')fail('host media signature missing');
   mediaReview={...draft.claim,ownerSignature:signed.signature,hostSignature:hostSig.hostSignature};
  }
  let topicReview=null,mediaBindingFingerprint=null;
  const fingerprint=createRequire(import.meta.url)(join(release,'src','lib','workbench','private-release-authority.js')).privateReleaseFingerprint;
  if(c.topic!==null){
   const {ownerSignature,hostSignature,...claim}=mediaReview;
   const canonical=JSON.stringify(Object.fromEntries(Object.entries(claim).sort(([a],[b])=>a<b?-1:a>b?1:0)));
   const reviewSha256=hash(Buffer.concat([Buffer.from('reader-workbench:production-media-review:v3\0'),Buffer.from(canonical)]));
   mediaBindingFingerprint=fingerprint({reviewSha256,base:claim.baseHostBindingFingerprint,owner:c.expectedOwnerSha256,host:c.expectedHostSha256});
   const action=c.topic.action;
   if(['sign','prepare-execution','authorize-execution','execute-joint'].includes(action)){
    const execution=action!=='sign',obsAction=execution?'observe-execution':'observe-proposal',signAction=execution?'sign-execution':'sign-proposal';
    await install(c.sshAlias,'topic-observe-request.json',{format:'reader-host-topic-sign-request/1',action:obsAction,sourceOperationId:c.topic.sourceOperationId});
    const observation=await holder.command('observe-topic-review');
    if(observation.format!=='reader-host-topic-observation/1'||observation.sourceOperationId!==c.topic.sourceOperationId||!hex(observation.receiptSha256)||observation.mediaBindingFingerprint!==mediaBindingFingerprint||!object(observation.pending))fail('topic observation mismatched');
    const now=Date.now(),end=Math.min(Date.parse(claim.expiresAt),Date.parse(proof.expiresAt));
    if(!Number.isFinite(end)||end<=now+1000)fail('topic approval window expired');
    const issuedAt=new Date(now).toISOString(),expiresAt=new Date(end).toISOString(),nonce=randomBytes(32).toString('hex');
    let review,intent=null;
    if(execution){
     intent=observation.intent;if(!object(intent)||observation.intentSha256!==fingerprint(intent))fail('topic execution observation mismatched');
     review={format:'reader-production-topic-execution-review/1',intentSha256:observation.intentSha256,issuedAt,expiresAt,nonce};
    }else review={format:'reader-production-topic-review/1',mediaBindingFingerprint,topicReviewReceiptSha256:observation.receiptSha256,pendingSha256:fingerprint(observation.pending),issuedAt,expiresAt,nonce};
    const signed=await signer(scripts.topic,[execution?'execution':'proposal',release],{review,intent,expectedPublicKeySha256:c.expectedOwnerSha256},key);
    await install(c.sshAlias,'topic-sign-request.json',{format:'reader-host-topic-sign-request/1',action:signAction,sourceOperationId:c.topic.sourceOperationId,review,ownerSignature:signed.ownerSignature});
    const hostTopic=await holder.command('sign-topic-review');
    if(hostTopic.format!=='reader-host-topic-signature/1'||typeof hostTopic.hostSignature!=='string')fail('topic host signature missing');
    topicReview={...review,ownerSignature:signed.ownerSignature,hostSignature:hostTopic.hostSignature};
   }
  }
  const mediaEnvelope=await unsigned(scripts.envelope,['--assemble'],{mode:c.mode,hostProfile:profile,hostAttestation:proof,ownerReview:hostRequest.ownerReview,...publicInput,readerBaseline:baseline,prepareExpectedSchemaSha256:c.prepareExpectedSchemaSha256,mediaPlan,mediaReview});
  const envelope=c.topic===null?mediaEnvelope:{format:'reader-production-topic-envelope/1',action:c.topic.action,sourceOperationId:c.topic.sourceOperationId,topicReview,mediaEnvelope};
  const bytes=compact(envelope);await install(c.sshAlias,'envelope.json',bytes);
  onArtifacts({envelope:bytes,operationId:profile.operationId});
  const sourceFd=openSync(c.sourcePackagePath,'r');let runnerInput;
  try{
   // FD 4 carries the exact envelope bytes, FD 5 the original encrypted source.
   runnerInput=JSON.parse((await invoke(process.execPath,[scripts.envelope,'--prepare-runner-input'],compact(publicInput),['ignore','pipe',sourceFd],30000,{4:bytes})).toString('utf8'));
  }finally{closeSync(sourceFd);}
  if(runnerInput.review?.sourceSha256!==runner.sourceSha256||runnerInput.review?.envelopeSha256!==hash(bytes))fail('runner input differs from reviewed source or envelope');
  const inputReview=await signer(scripts.runner,[],runnerInput,key);
  await install(c.sshAlias,'runner-input-review.json',inputReview);
  const bootstrap=await holder.command('assemble-bootstrap');
  if(bootstrap?.format!=='reader-production-bootstrap-created/1'||bootstrap.envelopeSha256!==hash(bytes))fail('bootstrap unavailable or mismatched');
  const interactive=c.topic!==null&&['authorize-execution','execute-joint'].includes(c.topic.action);
  const signChallenge=interactive?async challenge=>{
   const fields=['format','operationId','bindingFingerprint','leaseSha256','executionSha256','placementIntentSha256','expiresNoLaterThan'];
   if(!object(challenge)||Object.keys(challenge).length!==fields.length||!fields.every(k=>Object.hasOwn(challenge,k))||challenge.format!=='reader-production-topic-write-challenge/1'||challenge.operationId!==profile.operationId||challenge.bindingFingerprint!==mediaBindingFingerprint||!['leaseSha256','executionSha256','placementIntentSha256'].every(k=>hex(challenge[k])))fail('topic write challenge mismatch');
   const now=Date.now(),end=Math.min(Date.parse(challenge.expiresNoLaterThan),Date.parse(mediaReview.expiresAt),Date.parse(proof.expiresAt));
   if(!Number.isFinite(end)||end<=now+1000)fail('topic write window expired');
   const review={format:'reader-production-topic-write-review/1',operationId:challenge.operationId,bindingFingerprint:challenge.bindingFingerprint,leaseSha256:challenge.leaseSha256,executionSha256:challenge.executionSha256,placementIntentSha256:challenge.placementIntentSha256,issuedAt:new Date(now).toISOString(),expiresAt:new Date(end).toISOString(),nonce:randomBytes(32).toString('hex')};
   const signed=await signer(scripts.topic,['write',release],{review,intent:null,expectedPublicKeySha256:c.expectedOwnerSha256},key);
   return {...review,ownerSignature:signed.ownerSignature};
  }:null;
  const outcome=await holder.command('launch',30*60*1000,signChallenge);
  if(outcome.runnerResult?.ok!==true||outcome.completion?.runnerStarted!==true||outcome.completion?.runnerSucceeded!==true)fail('stage outcome uncertain; preserve journal');
  let archived=null;
  if(c.archiveAfterSuccess){archived=await holder.command('next-stage');if(archived.format!=='reader-production-stage-archived/1'||archived.operationId!==profile.operationId)fail('stage archive incomplete');}
  const facts={windowGeneration:profile.windowGeneration,readerSourceFreezeGeneration:profile.readerSourceFreezeGeneration,
               sourceCapabilityFingerprint:profile.sourceCapabilityFingerprint,stableTargetFingerprint:profile.stableTargetFingerprint,
               sourceId:profile.sourceId,readerSourceDumpSha256:profile.readerSourceDumpSha256};
  return {operationId:profile.operationId,outcome,archived,gateHeld:!c.archiveAfterSuccess,facts,
          migrationTimestamp:c.mode==='media'?c.mediaInputs.migrationTimestamp:null,
          databaseBeforeSha256:profile.pgDataSha256,readerBaselinePath:c.readerBaselinePath,planningInputSha256:request.planningInputSha256||null};
}

async function releaseClone(holder,c,prepared,last){
 if(!last.gateHeld)fail('final reconciliation gate is not held');
 const observed=await holder.command('observe-terminal');
 if(observed.format!=='reader-cutover-native-terminal-observation/1'||observed.operationId!==last.operationId||observed.releaseAuthorized!==false)fail('terminal observation refused');
 const candidate=await holder.command('prepare-release');
 if(candidate.format!=='reader-clone-cutover-release-candidate/1'||candidate.releaseAuthorized!==false||!object(candidate.policy)||candidate.policy.operationId!==last.operationId||candidate.policy.writerPolicySha256!==hash(prepared.writerBytes))fail('cutover candidate mismatch');
 const policyBytes=compact(candidate.policy);
 const draft=await unsigned(prepared.scripts.host,['--prepare'],{scope:'cutover-release',generation:prepared.writer.generation,writerPolicySha256:hash(prepared.writerBytes),pgPolicySha256:hash(policyBytes),ownerPublicKeySha256:c.expectedOwnerSha256});
 const signed=await signer(prepared.scripts.host,['--sign'],draft,prepared.key);
 await install(c.sshAlias,'cutover-release.json',policyBytes);await install(c.sshAlias,'cutover-release-approval.json',signed);
 const result=await holder.command('release-clone');
 if(result.format!=='reader-clone-cutover-ready/1'||result.sourceLockRetained!==true||result.trafficSwitched!==false)fail('clone release incomplete');
 return result;
}

async function prepareWorkflowMedia(alias,stageResult,artifact,config,outputDirectory){
 const result=stageResult?.outcome?.runnerResult;
 if(!object(result)||result.ok!==true||result.scope!=='read-only-plan'||!hex(result.mediaCandidateSha256)
       ||!Number.isSafeInteger(result.mediaCandidateBytes)||result.mediaCandidateBytes<1||result.mediaCandidateOperationId!==stageResult.operationId
       ||!artifact||artifact.operationId!==stageResult.operationId)fail('actual media candidate unavailable');
 const projectRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..'),qa=realpathSync(join(projectRoot,'qa')),output=resolve(outputDirectory);
 if(realpathSync(dirname(output))!==qa||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(basename(output)))fail('invalid private media staging directory');
 const body=await invoke('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',alias,'python3 -I -c '+quote(remoteMediaReader)+' '+quote(stageResult.operationId)],Buffer.alloc(0));
 if(body.length!==result.mediaCandidateBytes||hash(body)!==result.mediaCandidateSha256)fail('media candidate differs from runner evidence');
 const candidate=JSON.parse(body.toString('utf8'));
 if(candidate?.format!=='reader-production-media-review-candidate/1'||candidate.authorization!=='not-granted'||!Array.isArray(candidate.sourceFiles))fail('invalid media candidate');
 const retained=candidate.sourceFiles.filter(x=>x?.requiresReview===true).map(x=>x.storageKey);
 if(retained.some(x=>typeof x!=='string')||new Set(retained).size!==retained.length||retained.length!==result.mediaCandidateUnreferencedCount)fail('media disposition mismatch');
 mkdirSync(output,{mode:0o700});const temp=join(output,'private-stage');mkdirSync(temp,{mode:0o700});
 const candidatePath=join(output,'candidate.json'),envelopePath=join(output,'probe-envelope.json'),decisionPath=join(output,'decision.json'),outputPath=join(output,'media-plan.json');
 writeFileSync(candidatePath,body,{flag:'wx',mode:0o600});writeFileSync(envelopePath,artifact.envelope,{flag:'wx',mode:0o600});
 writeFileSync(decisionPath,compact({format:'reader-media-owner-disposition/1',candidateSha256:result.mediaCandidateSha256,retainUnreferenced:retained}),{flag:'wx',mode:0o600});
 const helper=fileURLToPath(new URL('./prepare-workflow-media-plan.mjs',import.meta.url));
 const invocation={projectRoot,releaseDirectory:config.releaseDirectory,candidatePath,candidateSha256:result.mediaCandidateSha256,sourcePackagePath:config.sourcePackagePath,envelopePath,decisionPath,stageParent:temp,outputPath};
 const built=JSON.parse((await invoke(process.execPath,[helper],compact(invocation),[],300000)).toString('utf8'));
 if(built?.ok!==true||!hex(built.planSha256)||!hex(built.bytesSha256)||hash(readFileSync(outputPath))!==built.bytesSha256)fail('actual media plan unavailable');
 return {format:'reader-automatic-media-plan/1',planPath:outputPath,planSha256:built.planSha256,bytesSha256:built.bytesSha256,authorizationGranted:false};
}

async function prepareUnknownBaseline(config,prepared,facts,inventory,outputDirectory,resolutions={}){
 if(!object(facts)||!hex(facts.sourceCapabilityFingerprint)||!hex(facts.stableTargetFingerprint)||
    inventory?.format!=='reader-clone-inventory-candidate/1'||inventory.authorizationGranted!==false||inventory.schemaStage!=='workbench22'||!hex(inventory.pgDataSha256))fail('actual baseline observations unavailable');
 const projectRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..'),qa=realpathSync(join(projectRoot,'qa')),output=resolve(outputDirectory);
 if(realpathSync(dirname(output))!==qa||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(basename(output)))fail('invalid baseline staging directory');
 const review={format:'reader-production-unknown-baseline-review/1',sourceFingerprint:facts.sourceCapabilityFingerprint,stableTargetFingerprint:facts.stableTargetFingerprint,targetDataSha256:inventory.pgDataSha256,resolutions};
 const signerPath=fileURLToPath(new URL('./sign-unknown-reader-baseline.cjs',import.meta.url));
 const baseline=await signer(signerPath,[prepared.release],{expectedOwnerSha256:config.expectedOwnerSha256,manifestSha256:hash(readFileSync(join(prepared.release,'manifest.json'))),review},prepared.key);
 const planning=await unsigned(prepared.scripts.envelope,['--prepare-unknown-planning'],{readerBaseline:baseline,ownerPublicKeySpkiBase64:prepared.publicInput.ownerPublicKeySpkiBase64,ownerPublicKeySha256:config.expectedOwnerSha256,sourceFingerprint:review.sourceFingerprint,stableTargetFingerprint:review.stableTargetFingerprint,targetDataSha256:review.targetDataSha256});
 if(planning.planningKind!=='restore'||!hex(planning.planningInputSha256)||planning.authorizationGranted!==false)fail('unknown baseline planning unavailable');
 mkdirSync(output,{mode:0o700});const baselinePath=join(output,'unknown-baseline.json');writeFileSync(baselinePath,compact(baseline),{flag:'wx',mode:0o600});
 return {format:'reader-automatic-unknown-baseline/1',baselinePath,planningInputSha256:planning.planningInputSha256,sourceFingerprint:review.sourceFingerprint,stableTargetFingerprint:review.stableTargetFingerprint,targetDataSha256:review.targetDataSha256,authorizationGranted:false};
}

function safeCreatedAtResolutions(result){
 if(result?.status!=='review-required'||result.readerIssuesTruncated!==false||!Number.isSafeInteger(result.readerIssueCount)||result.readerIssueCount<1||
    !Array.isArray(result.readerIssues)||result.readerIssues.length!==result.readerIssueCount)return null;
 const decisions={};
 for(const issue of result.readerIssues){
  if(!object(issue)||typeof issue.id!=='string'||!/^reader-issue-[a-f0-9]{32}$/.test(issue.id)||Object.hasOwn(decisions,issue.id)||
     issue.code!=='topic_base_field_unknown'||issue.subject?.type!=='topic'||issue.subject?.field!=='created_at'||
     typeof issue.subject.slug!=='string'||!issue.subject.slug||issue.otherBusinessFieldsAgreed!==true||
     !Array.isArray(issue.allowedResolutions)||issue.allowedResolutions.length!==1||issue.allowedResolutions[0]!=='keep-target'||
     issue.evidenceOmitted===true||!object(issue.evidence)||!object(issue.evidence.source)||!object(issue.evidence.target)||
     issue.evidence.source.known!==true||issue.evidence.target.known!==true||typeof issue.evidence.source.value!=='string'||typeof issue.evidence.target.value!=='string')return null;
  decisions[issue.id]={kind:'keep-target',reason:'Existing target creation time retained after all other business fields match.'};
 }
 return decisions;
}

function workflowValue(value,results){
 if(Array.isArray(value))return value.map(item=>workflowValue(item,results));
 if(!object(value))return value;
 const keys=Object.keys(value);
 if(keys.length===1&&keys[0]==='$uuid'){if(value.$uuid!==true)fail('invalid operation ID request');return randomUUID();}
 if(keys.length===1&&keys[0]==='$now'){if(value.$now!==true)fail('invalid timestamp request');return new Date().toISOString();}
 if(keys.length===1&&keys[0]==='$ref'){
  if(!Array.isArray(value.$ref)||value.$ref.length<2||value.$ref.length>12||value.$ref.some(x=>typeof x!=='string'||!/^\w+$/.test(x)||['__proto__','prototype','constructor'].includes(x)))fail('invalid evidence reference');
  let found=results;for(const key of value.$ref){if(!object(found)||!Object.hasOwn(found,key))fail('required earlier evidence unavailable');found=found[key];}
  if(found===undefined||found===null)fail('required earlier evidence unavailable');return structuredClone(found);
 }
 if(keys.length===1&&keys[0]==='$planningPrepare'){
  const expected=workflowValue(value.$planningPrepare,results);
  if(typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected))fail('expected schema digest unavailable');
  // privateReleaseFingerprint of productionPlanningInputSha256's fixed body.
  return hash(Buffer.from(JSON.stringify({expectedPreparedSchemaSha256:expected,kind:'prepare',sessionPolicy:'preserve',topicPolicy:'retain-target'})));
 }
 if(keys.some(k=>k.startsWith('$')||['__proto__','prototype','constructor'].includes(k)))fail('invalid workflow expression');
 return Object.fromEntries(keys.map(k=>[k,workflowValue(value[k],results)]));
}

async function runWorkflow(workflow){
 if(!object(workflow)||Object.keys(workflow).sort().join(',')!=='finish,format,sourcePackagePath,stages'||workflow.format!=='reader-clone-automatic-workflow/1'||!['release-clone','wait'].includes(workflow.finish)||typeof workflow.sourcePackagePath!=='string'||!Array.isArray(workflow.stages)||workflow.stages.length<1||workflow.stages.length>32)fail('invalid workflow');
 const results=Object.create(null),names=new Set(),artifacts=new Map(),configs=new Map(),requests=new Map();let holder=null,current=null,prepared=null,last=null,identity=null;
 if(lstatSync(workflow.sourcePackagePath).isSymbolicLink())fail('source package must not be a symlink');
 const sourceFd=openSync(workflow.sourcePackagePath,'r');try{results.source=inspectFinalSourceHeader(sourceFd);}finally{closeSync(sourceFd);}
 names.add('source');
 try{
  for(const item of workflow.stages){
   if(object(item)&&Object.keys(item).sort().join(',')==='name,signUnknownBaseline'){
    if(typeof item.name!=='string'||!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(item.name)||names.has(item.name)||!holder||last?.gateHeld)fail('invalid unknown baseline request');
    names.add(item.name);const req=workflowValue(item.signUnknownBaseline,results);
    if(!object(req)||Object.keys(req).sort().join(',')!=='fromStage,inventoryStage,outputDirectory'||typeof req.fromStage!=='string'||typeof req.inventoryStage!=='string'||typeof req.outputDirectory!=='string'||!Object.hasOwn(results,req.fromStage)||!Object.hasOwn(results,req.inventoryStage)||!configs.has(req.fromStage))fail('unknown baseline facts unavailable');
    const c=configs.get(req.fromStage),checked=preflight(c,requests.get(req.fromStage)),built=await prepareUnknownBaseline(c,checked,results[req.fromStage].facts,results[req.inventoryStage],req.outputDirectory);
    results[item.name]=built;process.stdout.write(JSON.stringify({format:'reader-automatic-baseline-completed/1',name:item.name,...built})+'\n');continue;
   }
   if(object(item)&&Object.keys(item).sort().join(',')==='name,observePreparedInventory'){
    if(typeof item.name!=='string'||!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(item.name)||names.has(item.name)||item.observePreparedInventory!==true||!holder||last?.gateHeld)fail('invalid prepared inventory observation');
    names.add(item.name);const observed=await holder.command('observe-prepared-inventory');
    if(observed.format!=='reader-clone-inventory-candidate/1'||observed.authorizationGranted!==false||observed.schemaStage!=='workbench22'||!hex(observed.pgDataSha256)||!hex(observed.pgSchemaSha256))fail('prepared inventory unavailable');
    results[item.name]=observed;process.stdout.write(JSON.stringify({format:'reader-automatic-observation-completed/1',name:item.name,observation:observed})+'\n');continue;
   }
   if(object(item)&&Object.keys(item).sort().join(',')==='name,prepareMediaPlan'){
    if(typeof item.name!=='string'||!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(item.name)||names.has(item.name)||!holder||last?.gateHeld)fail('invalid media plan preparation');
    names.add(item.name);const req=workflowValue(item.prepareMediaPlan,results);
    if(!object(req)||Object.keys(req).sort().join(',')!=='fromStage,outputDirectory'||typeof req.fromStage!=='string'||typeof req.outputDirectory!=='string'||!Object.hasOwn(results,req.fromStage)||!configs.has(req.fromStage))fail('media candidate reference unavailable');
    const built=await prepareWorkflowMedia(current.sshAlias,results[req.fromStage],artifacts.get(req.fromStage),configs.get(req.fromStage),req.outputDirectory);
    results[item.name]=built;process.stdout.write(JSON.stringify({format:'reader-automatic-media-plan-completed/1',name:item.name,...built})+'\n');continue;
   }
   if(object(item)&&['name,observeReconcile','name,observeReconcile,when'].includes(Object.keys(item).sort().join(','))){
    if(typeof item.name!=='string'||!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(item.name)||names.has(item.name)||!holder||last?.gateHeld)fail('invalid reconcile observation');
    names.add(item.name);
    if(Object.hasOwn(item,'when')){if(!object(item.when)||Object.keys(item.when).sort().join(',')!=='equals,ref')fail('invalid workflow condition');if(workflowValue({$ref:item.when.ref},results)!==item.when.equals)continue;}
    const req=workflowValue(item.observeReconcile,results);
    if(!object(req)||Object.keys(req).sort().join(',')!=='checkpointSha256,operationId,sourceId'||!hex(req.checkpointSha256)||!hex(req.sourceId)||typeof req.operationId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(req.operationId))fail('reconcile facts unavailable');
    await install(current.sshAlias,'reconcile-observation-request.json',{format:'reader-reconcile-observation-request/1',operationId:req.operationId,sourceId:req.sourceId});
    const observed=await holder.command('observe-reconcile');
    if(observed.format!=='reader-reconcile-observation/1'||observed.authorizationGranted!==false||observed.checkpointOperationId!==req.operationId||observed.checkpointSha256!==req.checkpointSha256)fail('checkpoint observation mismatch');
    results[item.name]=observed;process.stdout.write(JSON.stringify({format:'reader-automatic-observation-completed/1',name:item.name,observation:observed})+'\n');continue;
   }
   if(!object(item)||!['config,name,profileRequest','config,name,profileRequest,when'].includes(Object.keys(item).sort().join(','))||typeof item.name!=='string'||!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(item.name)||names.has(item.name))fail('invalid workflow stage');
   names.add(item.name);
   if(Object.hasOwn(item,'when')){
    if(!object(item.when)||Object.keys(item.when).sort().join(',')!=='equals,ref')fail('invalid workflow condition');
    const actual=workflowValue({$ref:item.when.ref},results);if(actual!==item.when.equals)continue;
   }
   const c=workflowValue(item.config,results),request=workflowValue(item.profileRequest,results);
   if(!object(c)||!object(request)||c.profileRequestPath!==null||resolve(c.sourcePackagePath)!==resolve(workflow.sourcePackagePath))fail('workflow requires the same source and an in-memory profile request');
   const stagePrepared=preflight(c,request);
   if(!holder){if(results.source.sourceSha256!==stagePrepared.runner.sourceSha256)fail('source header candidate differs from reviewed package');holder=new Holder(c.sshAlias);identity={alias:c.sshAlias,runnerSha256:hash(stagePrepared.runnerBytes),writerSha256:hash(stagePrepared.writerBytes),sourceSha256:stagePrepared.runner.sourceSha256};const state=await provisionReviewedState(holder,c,stagePrepared);process.stdout.write(JSON.stringify(state)+'\n');}
   else if(last?.gateHeld||c.sshAlias!==identity.alias||hash(stagePrepared.runnerBytes)!==identity.runnerSha256||hash(stagePrepared.writerBytes)!==identity.writerSha256||stagePrepared.runner.sourceSha256!==identity.sourceSha256)fail('live workflow identity or gate changed');
   current=c;prepared=stagePrepared;last=await stage(c,holder,prepared,value=>artifacts.set(item.name,value));configs.set(item.name,c);requests.set(item.name,request);
   if(identity.facts){for(const k of Object.keys(last.facts))if(last.facts[k]!==identity.facts[k])fail('live source or target identity changed');}
   else identity.facts=last.facts;
   results[item.name]=last;process.stdout.write(JSON.stringify({format:'reader-automatic-stage-completed/1',name:item.name,...last})+'\n');
   if(last.outcome.runnerResult.status==='review-required'){
    const resolutions=safeCreatedAtResolutions(last.outcome.runnerResult);
    const previousBaseline=typeof current.readerBaselinePath==='string'?readJson(current.readerBaselinePath):null;
    if(resolutions&&previousBaseline?.format==='reader-production-unknown-baseline-review/1'&&object(previousBaseline.resolutions)&&Object.keys(previousBaseline.resolutions).length===0&&
       previousBaseline.sourceFingerprint===last.facts.sourceCapabilityFingerprint&&previousBaseline.stableTargetFingerprint===last.facts.stableTargetFingerprint&&current.archiveAfterSuccess===true){
     const inventory=await holder.command('observe-prepared-inventory');
     if(inventory?.pgDataSha256!==previousBaseline.targetDataSha256||inventory.schemaStage!=='workbench22'||inventory.authorizationGranted!==false)fail('conflict target changed');
     const qa=realpathSync(join(resolve(dirname(fileURLToPath(import.meta.url)),'..'),'qa'));
     const revised=await prepareUnknownBaseline(current,prepared,last.facts,inventory,join(qa,'auto-baseline-'+randomUUID()),resolutions);
     current={...current,readerBaselinePath:revised.baselinePath};
     const newRequest={...request,operationId:randomUUID(),planningInputSha256:revised.planningInputSha256};
     prepared=preflight(current,newRequest);last=await stage(current,holder,prepared,value=>artifacts.set(item.name,value));
     for(const k of Object.keys(last.facts))if(last.facts[k]!==identity.facts[k])fail('live source or target identity changed');
     configs.set(item.name,current);requests.set(item.name,newRequest);results[item.name]=last;
     process.stdout.write(JSON.stringify({format:'reader-automatic-resolution-stage-completed/1',name:item.name,...last})+'\n');
    }
    if(last.outcome.runnerResult.status==='review-required'){
     process.stdout.write(JSON.stringify({format:'reader-automatic-review-held/1',operationId:last.operationId,automaticRetry:false})+'\n');
     await new Promise((_,reject)=>holder.process.once('exit',()=>reject(new Error('holder exited; preserve journal'))));
    }
   }
  }
  if(!holder||!last)fail('workflow has no completed stage');
  if(workflow.finish==='release-clone'){
   if(!last.gateHeld)fail('workflow has no retained final gate');
   const result=await releaseClone(holder,current,prepared,last);process.stdout.write(JSON.stringify(result)+'\n');return;
  }
  process.stdout.write(JSON.stringify({format:'reader-automatic-gate-held/1',operationId:last.operationId,candidate:!last.gateHeld,automaticRetry:false})+'\n');
  // Keep the single holder alive without requiring user input; external process
  // supervision must retain this process and decide how to finish or recover.
  await new Promise((_,reject)=>holder.process.once('exit',()=>reject(new Error('holder exited; preserve journal'))));
 }finally{if(holder)holder.close();}
}

async function main(){
 if(process.argv.length!==3)fail('supply exactly one local configuration JSON');
 const first=readJson(process.argv[2]);
 if(first.format==='reader-clone-automatic-workflow/1'){await runWorkflow(first);return;}
 if(!object(first)||typeof first.sshAlias!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(first.sshAlias))fail('invalid SSH alias');
 const firstPrepared=preflight(first);
 const holder=new Holder(first.sshAlias);
 try{
  let current=first,prepared=firstPrepared,last=await stage(current,holder,prepared);process.stdout.write(JSON.stringify({format:'reader-stage-completed/1',...last})+'\n');
  // Feed further stage configuration paths on stdin after reviewing real prior
  // results. The holder and original source lock remain live between stages.
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
  for await(const line of lines){
   if(!line)continue;
   if(line==='exit')break;
   if(line==='release-clone'){const result=await releaseClone(holder,current,prepared,last);process.stdout.write(JSON.stringify(result)+'\n');return;}
   if(last.gateHeld)fail('current stage gate is still held; reconcile before advancing');
   const next=readJson(line);if(next.sshAlias!==first.sshAlias)fail('SSH alias changed between stages');
   current=next;prepared=preflight(next);last=await stage(next,holder,prepared);process.stdout.write(JSON.stringify({format:'reader-stage-completed/1',...last})+'\n');
  }
 }finally{holder.close();}
}
export {Holder,preflight,workflowValue,safeCreatedAtResolutions,stageMediaObservation,install,invoke,signer,unsigned,cleanEnv};
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
 main().catch(error=>{process.stderr.write('Stage stopped; preserve all durable evidence: '+error.message+'\n');process.exitCode=1;});
