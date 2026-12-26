/** Owner-signed source freeze and fresh clone provisioning; no private key or
 * database password is sent over SSH. A failed action is never retried. */
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,realpathSync,existsSync,lstatSync,createReadStream} from 'node:fs';
import {resolve,join,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {install,invoke,signer,unsigned,cleanEnv} from './coordinate-clone-stage.mjs';

const fail=x=>{throw new Error(x);};
const digest=x=>createHash('sha256').update(x).digest('hex');
const compact=x=>Buffer.from(JSON.stringify(x)+'\n');
const quote=x=>"'"+x.replaceAll("'","'\\''")+"'";
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const signerPath=join(root,'scripts','sign-host-quarantine-review.mjs');
const generator=join(root,'scripts','prepare-clone-policy-candidates.py');
const statusCode=String.raw`import sys,json
sys.path.insert(0,'/usr/local/lib/reader-workbench')
import host_reader_source_entry as entry
entry._trusted_path()
import host_reader_source_freeze as source
print(json.dumps(source.require_reader_source_frozen(),separators=(',',':'))) `;
const freezeHashCode=String.raw`import os,stat,hashlib
fd=os.open('/etc/reader-workbench/reader-freeze.json',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd)
 if not stat.S_ISREG(s.st_mode) or s.st_uid!=0 or s.st_gid!=0 or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1 or not 0<s.st_size<=8192: raise RuntimeError()
 raw=os.read(fd,s.st_size+1);t=os.fstat(fd)
 if len(raw)!=s.st_size or (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)!=(t.st_dev,t.st_ino,t.st_size,t.st_mtime_ns,t.st_ctime_ns): raise RuntimeError()
 print(hashlib.sha256(raw).hexdigest())
finally:os.close(fd)`;
const unitHashCode=String.raw`import os,stat,hashlib
fd=os.open('/etc/systemd/system/reader-workbench-source-freeze.service',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd)
 if not stat.S_ISREG(s.st_mode) or s.st_uid!=0 or s.st_gid!=0 or s.st_mode&0o022 or s.st_nlink!=1 or not 0<s.st_size<=8192: raise RuntimeError()
 raw=os.read(fd,s.st_size+1);t=os.fstat(fd)
 if len(raw)!=s.st_size or (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)!=(t.st_dev,t.st_ino,t.st_size,t.st_mtime_ns,t.st_ctime_ns): raise RuntimeError()
 print(hashlib.sha256(raw).hexdigest())
finally:os.close(fd)`;
const sourceReceiver=String.raw`import os,sys,stat,hashlib,re
if os.geteuid()!=0 or len(sys.argv)!=2 or not re.fullmatch(r'[a-f0-9]{64}',sys.argv[1]): raise RuntimeError('invalid source digest')
sys.path.insert(0,'/usr/local/lib/reader-workbench')
import host_reader_source_entry as entry
entry._trusted_path()
import host_media_quarantine as paths
import host_hba_backup as backup
fd=paths._open_root_controlled_path('/var/lib/reader-workbench/production-input')
try:
 d=os.fstat(fd)
 if (d.st_uid,d.st_gid,stat.S_IMODE(d.st_mode))!=(0,101,0o750) or not backup._known_xattrs(fd): raise RuntimeError('invalid input directory')
 out=os.open('source.rwbfp',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=fd);h=hashlib.sha256();size=0
 try:
  os.fchown(out,100,101);os.fchmod(out,0o600)
  while True:
   b=sys.stdin.buffer.read(1048576)
   if not b:break
   size+=len(b)
   if size>1073774604:raise RuntimeError('source too large')
   h.update(b);view=memoryview(b)
   while view:
    n=os.write(out,view)
    if n<=0:raise RuntimeError('short write')
    view=view[n:]
  if size==0 or h.hexdigest()!=sys.argv[1]:raise RuntimeError('source digest mismatch')
  os.fsync(out);s=os.fstat(out)
  if not stat.S_ISREG(s.st_mode) or (s.st_uid,s.st_gid,stat.S_IMODE(s.st_mode))!=(100,101,0o600) or s.st_nlink!=1 or s.st_size!=size or not backup._known_xattrs(out):raise RuntimeError('source identity mismatch')
 finally:os.close(out)
 os.fsync(fd);after=os.stat('/var/lib/reader-workbench/production-input',follow_symlinks=False)
 if (after.st_dev,after.st_ino)!=(d.st_dev,d.st_ino):raise RuntimeError('input directory changed')
 print(h.hexdigest(),flush=True)
finally:os.close(fd)`;
const sourceExisting=String.raw`import os,sys,stat,hashlib,re,json
if os.geteuid()!=0 or len(sys.argv)!=2 or not re.fullmatch(r'[a-f0-9]{64}',sys.argv[1]): raise RuntimeError('invalid source digest')
sys.path.insert(0,'/usr/local/lib/reader-workbench')
import host_reader_source_entry as entry
entry._trusted_path()
import host_media_quarantine as paths
import host_hba_backup as backup
d=paths._open_root_controlled_path('/var/lib/reader-workbench/production-input')
try:
 ds=os.fstat(d)
 if (ds.st_uid,ds.st_gid,stat.S_IMODE(ds.st_mode))!=(0,101,0o750) or not backup._known_xattrs(d): raise RuntimeError('invalid input directory')
 try: f=os.open('source.rwbfp',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=d)
 except FileNotFoundError: print(json.dumps({'status':'absent'}));sys.exit(0)
 try:
  a=os.fstat(f)
  if not stat.S_ISREG(a.st_mode) or (a.st_uid,a.st_gid,stat.S_IMODE(a.st_mode))!=(100,101,0o600) or a.st_nlink!=1 or not 0<a.st_size<=1073774604 or not backup._known_xattrs(f): raise RuntimeError('invalid source identity')
  h=hashlib.sha256();count=0
  while True:
   b=os.read(f,1048576)
   if not b:break
   count+=len(b);h.update(b)
  z=os.fstat(f);linked=os.stat('source.rwbfp',dir_fd=d,follow_symlinks=False)
  identity=lambda s:(s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
  if count!=a.st_size or identity(a)!=identity(z) or identity(a)!=identity(linked) or h.hexdigest()!=sys.argv[1]:raise RuntimeError('source changed or digest mismatch')
  print(json.dumps({'status':'verified','sha256':h.hexdigest()}))
 finally:os.close(f)
finally:os.close(d)`;
const installedBaseHashes=String.raw`import sys,json,hashlib
sys.path.insert(0,'/usr/local/lib/reader-workbench')
import host_reader_source_entry as entry
entry._trusted_path()
import host_quarantine_approval as approval
print(json.dumps({name:hashlib.sha256(approval._read_file(name,0o600,8192)).hexdigest() for name in ('production-runner.json','fresh-media.json')}))`;
function exact(v,keys){if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join(',')!==[...keys].sort().join(','))fail('invalid provision configuration');}
async function ssh(alias,command,input=Buffer.alloc(0),timeout=120000){return await invoke('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',alias,command],input,[],timeout);}
async function uploadSource(alias,path,expected){
 const before=lstatSync(path);if(before.isSymbolicLink()||!before.isFile()||before.size<1||before.size>1073774604||!/^[a-f0-9]{64}$/.test(expected))fail('source package unavailable');
 const existing=JSON.parse((await ssh(alias,'python3 -I -c '+quote(sourceExisting)+' '+quote(expected))).toString('utf8'));
 if(existing?.status==='verified'&&existing.sha256===expected)return;
 if(existing?.status!=='absent'||Object.keys(existing).length!==1)fail('existing source identity uncertain');
 await new Promise((ok,bad)=>{
  const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',alias,'python3 -I -c '+quote(sourceReceiver)+' '+quote(expected)],{stdio:['pipe','pipe','pipe'],env:cleanEnv(),windowsHide:true});
  const stream=createReadStream(path),out=[];let length=0,done=false;
  const timer=setTimeout(()=>{stream.destroy();child.kill();finish(new Error('source upload timed out'));},600000);
  function finish(error){if(done)return;done=true;clearTimeout(timer);if(error)bad(error);else ok();}
  stream.on('error',error=>{child.kill();finish(error);});child.on('error',error=>{stream.destroy();finish(error);});
  child.stdin.on('error',error=>{stream.destroy();child.kill();finish(error);});
  child.stdout.on('data',part=>{length+=part.length;if(length<=256)out.push(part);else child.kill();});child.stderr.on('data',()=>{});
  child.on('close',code=>{try{const after=lstatSync(path);if(code!==0||length>256||Buffer.concat(out).toString('ascii').trim()!==expected||after.isSymbolicLink()||before.dev!==after.dev||before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs)finish(new Error('source delivery incomplete; preserve remote file'));else finish();}catch(error){finish(error);}});
  stream.pipe(child.stdin);
 });
}
async function signed(scope,policy,ownerKey,ownerPin){
 const hash=digest(policy),p=JSON.parse(policy.toString('utf8'));
 if(p.ownerPublicKeySha256!==ownerPin||typeof p.generation!=='string'||!/^[a-f0-9]{64}$/.test(p.generation))fail('policy owner or generation mismatch');
 const draft=await unsigned(signerPath,['--prepare'],{scope,generation:p.generation,writerPolicySha256:hash,pgPolicySha256:hash,ownerPublicKeySha256:ownerPin});
 return await signer(signerPath,['--sign'],draft,ownerKey);
}
async function waitSource(alias){
 let last;
 for(let i=0;i<60;i++){
  try{const b=await ssh(alias,'python3 -I -c '+quote(statusCode),Buffer.alloc(0),5000);last=JSON.parse(b.toString('utf8'));if(last.format==='reader-source-writes-frozen/1'&&last.lockHeld===true&&last.sourceWritesFrozen===true)return last;}catch{}
  await new Promise(ok=>setTimeout(ok,1000));
 }
 fail('source freeze not confirmed; preserve holder and journal');
}
async function main(){
 const mode=process.argv.length===3?'all':process.argv.length===4&&['--media-only','--continue-after-media'].includes(process.argv[2])?process.argv[2]:null;
 if(!mode)fail('one local provision JSON and an optional stage are required');
 const configPath=resolve(process.argv[mode==='all'?2:3]),configBytes=readFileSync(configPath),c=JSON.parse(configBytes.toString('utf8'));
 const markerPath=configPath+'.media-ready.json',continuePath=configPath+'.continue-intent.json';
 const keys=['sshAlias','ownerKeyPath','ownerPublicKeySha256','freezePolicyPath','baseFactsPath','freshPgFactsPath','sourcePackagePath','baseOutputDirectory','pgOutputDirectory','sourceObservationPath','runnerIPv4','postcloneFactsPath','postcloneOutputDirectory','workflowPath','restartPolicyPath'];exact(c,keys);
 if(typeof c.sshAlias!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(c.sshAlias)||typeof c.ownerPublicKeySha256!=='string'||!/^[a-f0-9]{64}$/.test(c.ownerPublicKeySha256)||keys.filter(k=>!['sshAlias','ownerPublicKeySha256'].includes(k)).some(k=>typeof c[k]!=='string'||!c[k]))fail('missing provision facts');
 const qa=realpathSync(join(root,'qa'));
 for(const path of [c.baseOutputDirectory,c.pgOutputDirectory,c.sourceObservationPath,c.postcloneFactsPath,c.postcloneOutputDirectory,c.restartPolicyPath])if(realpathSync(dirname(resolve(path)))!==qa||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(basename(path))||(existsSync(path)&&(mode!=='--continue-after-media'||path!==c.baseOutputDirectory)))fail('provision staging must be new direct qa children');
 if(mode==='--continue-after-media'&&(!existsSync(c.baseOutputDirectory)||lstatSync(c.baseOutputDirectory).isSymbolicLink()||!lstatSync(c.baseOutputDirectory).isDirectory()||existsSync(continuePath)))fail('media stage or continuation state unavailable');
 if(mode!=='--continue-after-media'&&(existsSync(markerPath)||existsSync(continuePath)))fail('provision stage already started');
 for(const path of [c.freezePolicyPath,c.baseFactsPath,c.freshPgFactsPath,c.sourcePackagePath,c.ownerKeyPath,c.workflowPath])if(lstatSync(path).isSymbolicLink()||!lstatSync(path).isFile())fail('required local material unavailable');
 const flow=JSON.parse(readFileSync(c.workflowPath,'utf8'));
 if(flow?.format!=='reader-clone-automatic-workflow/1'||resolve(flow.sourcePackagePath)!==resolve(c.sourcePackagePath)||!Array.isArray(flow.stages)||flow.stages.length===0)fail('workflow does not use selected source');
 const freezeBytes=readFileSync(c.freezePolicyPath),freeze=JSON.parse(freezeBytes);
 if(freeze?.format!=='reader-source-freeze-policy/1'||freeze.ownerPublicKeySha256!==c.ownerPublicKeySha256)fail('freeze policy mismatch');
 const pgFacts=JSON.parse(readFileSync(c.freshPgFactsPath,'utf8'));
 if(!pgFacts||typeof pgFacts!=='object'||Object.keys(pgFacts).sort().join(',')!=='containerName,imageId,networkId,volumeName'||typeof pgFacts.volumeName!=='string'||typeof pgFacts.containerName!=='string'||!pgFacts.volumeName.startsWith('readerwb-pg-')||!pgFacts.containerName.startsWith('readerwb-pg-')||pgFacts.volumeName===pgFacts.containerName||typeof pgFacts.imageId!=='string'||!/^sha256:[a-f0-9]{64}$/.test(pgFacts.imageId)||typeof pgFacts.networkId!=='string'||!/^[a-f0-9]{64}$/.test(pgFacts.networkId))fail('fresh PG facts incomplete');
 // Check the real local Owner pin before any remote mutation; discard this
 // unsigned-to-the-host, never-consumed review and sign afresh at each step.
 await signed('reader-freeze',freezeBytes,c.ownerKeyPath,c.ownerPublicKeySha256);
 const actual=(await ssh(c.sshAlias,'python3 -I -c '+quote(freezeHashCode))).toString('ascii').trim();
 if(actual!==digest(freezeBytes))fail('remote freeze policy differs');
 const expectedUnit=digest(readFileSync(join(root,'scripts','reader-workbench-source-freeze.service')));
 if((await ssh(c.sshAlias,'python3 -I -c '+quote(unitHashCode))).toString('ascii').trim()!==expectedUnit)fail('installed source holder unit differs');
 if((await ssh(c.sshAlias,'/usr/bin/systemctl show --property=FragmentPath --value reader-workbench-source-freeze.service')).toString('utf8').trim()!=='/etc/systemd/system/reader-workbench-source-freeze.service'||
    (await ssh(c.sshAlias,'/usr/bin/systemctl show --property=DropInPaths --value reader-workbench-source-freeze.service')).toString('utf8').trim()!=='')fail('source holder unit has unexpected overrides');
 if(mode!=='--continue-after-media')await invoke('python',[generator,'base','--freeze',c.freezePolicyPath,'--facts',c.baseFactsPath,'--source-package',c.sourcePackagePath,'--output',c.baseOutputDirectory],Buffer.alloc(0));
 const production=readFileSync(join(c.baseOutputDirectory,'production-runner.json')),media=readFileSync(join(c.baseOutputDirectory,'fresh-media.json'));
 const sourceSha=JSON.parse(production).sourceSha256;
 const expectedMarker={format:'reader-provision-media-ready/1',configSha256:digest(configBytes),freezeSha256:digest(freezeBytes),baseFactsSha256:digest(readFileSync(c.baseFactsPath)),pgFactsSha256:digest(readFileSync(c.freshPgFactsPath)),workflowSha256:digest(readFileSync(c.workflowPath)),runnerSha256:digest(production),mediaSha256:digest(media),sourceSha256:sourceSha,generation:freeze.generation,volumeName:JSON.parse(media).volumeName};
 let created;
 if(mode==='--continue-after-media'){
  if(lstatSync(markerPath).isSymbolicLink()||JSON.stringify(JSON.parse(readFileSync(markerPath,'utf8')))!==JSON.stringify(expectedMarker)||digest(readFileSync(c.sourcePackagePath))!==sourceSha)fail('media stage material changed');
  const existing=JSON.parse((await ssh(c.sshAlias,'python3 -I -c '+quote(sourceExisting)+' '+quote(sourceSha))).toString('utf8'));
  if(existing?.status!=='verified'||existing.sha256!==sourceSha)fail('previously delivered source unavailable');
  const installed=JSON.parse((await ssh(c.sshAlias,'python3 -I -c '+quote(installedBaseHashes))).toString('utf8'));
  if(installed['production-runner.json']!==digest(production)||installed['fresh-media.json']!==digest(media))fail('installed base policies changed');
  created={created:true,generation:freeze.generation,volumeName:expectedMarker.volumeName,gateOpened:false,mayCommit:false};
 }else{
  await uploadSource(c.sshAlias,c.sourcePackagePath,sourceSha);
  await install(c.sshAlias,'production-runner.json',production);await install(c.sshAlias,'fresh-media.json',media);
  await install(c.sshAlias,'fresh-media-approval.json',await signed('media-provision',media,c.ownerKeyPath,c.ownerPublicKeySha256));
  created=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --create-fresh-media')).toString('utf8'));
  if(created?.created!==true||created.generation!==freeze.generation||created.gateOpened!==false||created.mayCommit!==false)fail('fresh media provisioning did not finish');
 }
 const mediaPreflight=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --preflight-isolated-media')).toString('utf8'));
 if(mediaPreflight?.format!=='reader-isolated-media-preflight/1'||mediaPreflight.ok!==true||mediaPreflight.generation!==freeze.generation||mediaPreflight.volumeName!==created.volumeName||mediaPreflight.gateOpened!==false)fail('isolated media preflight refused at '+String(mediaPreflight?.stage||'unknown')+'; old Reader has not been stopped');
 if(mode==='--media-only'){
  writeFileSync(markerPath,compact(expectedMarker),{flag:'wx',mode:0o600});
  process.stdout.write(JSON.stringify({format:'reader-provision-media-ready/1',generation:freeze.generation,volumeName:created.volumeName,preflightPassed:true,oldReaderStopped:false,automaticContinuation:false})+'\n');return;
 }
 if(mode==='--continue-after-media')writeFileSync(continuePath,compact({format:'reader-provision-continuation-intent/1',mediaReadySha256:digest(compact(expectedMarker))}),{flag:'wx',mode:0o600});
 const restartCandidate=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --observe-restart-window')).toString('utf8'));
 if(restartCandidate?.format!=='reader-restart-window-candidate/1'||restartCandidate.authorizationGranted!==false||restartCandidate.policy?.generation!==freeze.generation||restartCandidate.policy?.sourceContainerId!==freeze.sourceContainerId||restartCandidate.policy?.ownerPublicKeySha256!==c.ownerPublicKeySha256)fail('old Reader writer identity unavailable');
 const restartBytes=compact(restartCandidate.policy);writeFileSync(c.restartPolicyPath,restartBytes,{flag:'wx',mode:0o600});
 await install(c.sshAlias,'restart-window.json',restartBytes);await install(c.sshAlias,'restart-window-approval.json',await signed('restart-window',restartBytes,c.ownerKeyPath,c.ownerPublicKeySha256));
 const restart=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --hold-restart-window')).toString('utf8'));
 if(restart?.format!=='reader-restart-window-held/1'||restart.webId!==restartCandidate.policy.web.id||restart.webStopped!==true||restart.oldRestartPolicyRecorded!==true)fail('old Reader restart restriction unconfirmed');
 await install(c.sshAlias,'reader-freeze-approval.json',await signed('reader-freeze',freezeBytes,c.ownerKeyPath,c.ownerPublicKeySha256));
 // The fixed, reviewed systemd unit owns the transaction independently of the
 // local workstation and SSH connection. It is never enabled or auto-restarted.
 await ssh(c.sshAlias,'/usr/bin/systemctl start reader-workbench-source-freeze.service');
 try{
  const observed=await waitSource(c.sshAlias);
  for(const k of ['generation','windowGeneration','sourceContainerId','databaseOid','systemIdentifier'])if(observed[k]!==freeze[k])fail('source freeze identity changed');
  writeFileSync(c.sourceObservationPath,compact(observed),{flag:'wx',mode:0o600});
  await invoke('python',[generator,'fresh-pg','--freeze',c.freezePolicyPath,'--facts',c.freshPgFactsPath,'--runner',join(c.baseOutputDirectory,'production-runner.json'),'--source-observation',c.sourceObservationPath,'--output',c.pgOutputDirectory],Buffer.alloc(0));
  const pg=readFileSync(join(c.pgOutputDirectory,'fresh-pg.json'));await install(c.sshAlias,'fresh-pg.json',pg);
  await install(c.sshAlias,'fresh-pg-approval.json',await signed('pg-provision',pg,c.ownerKeyPath,c.ownerPublicKeySha256));
  const provision=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --create-reviewed-pg',Buffer.alloc(0),300000)).toString('utf8'));
  if(provision?.created!==true||provision.generation!==freeze.generation||provision.gateOpened!==false||typeof provision.containerId!=='string'||!/^[a-f0-9]{64}$/.test(provision.containerId))fail('fresh PG provisioning did not finish');
  await install(c.sshAlias,'pg-import-approval.json',await signed('pg-import',pg,c.ownerKeyPath,c.ownerPublicKeySha256));
  const imported=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --import-reviewed-pg',Buffer.alloc(0),300000)).toString('utf8'));
  if(imported?.restored!==true||imported.generation!==freeze.generation||imported.gateOpened!==false)fail('clone import did not finish');
  await install(c.sshAlias,'postclone-observe-request.json',{format:'reader-postclone-observation-request/1',runnerIPv4:c.runnerIPv4});
  const post=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --observe-postclone',Buffer.alloc(0),120000)).toString('utf8'));
  if(post?.format!=='reader-postclone-observation/1'||post.generation!==freeze.generation||post.authorizationGranted!==false||post.facts?.postgres?.containerId!==provision.containerId)fail('post-clone facts unavailable');
  writeFileSync(c.postcloneFactsPath,compact(post.facts),{flag:'wx',mode:0o600});
  await invoke('python',[generator,'postclone','--freeze',c.freezePolicyPath,'--facts',c.postcloneFactsPath,'--runner',join(c.baseOutputDirectory,'production-runner.json'),'--fresh-pg',join(c.pgOutputDirectory,'fresh-pg.json'),'--output',c.postcloneOutputDirectory],Buffer.alloc(0));
  const names=['pg-container.json','runner-binding.json','media-fence.json','network-fence.json','quarantine.json'],policies={};
  for(const name of names)policies[name]=readFileSync(join(c.postcloneOutputDirectory,name));
  const wp=JSON.parse(policies['quarantine.json']);
  if(wp.version!==2||wp.runnerServicePolicySha256!==null||wp.ownerPublicKeySha256!==c.ownerPublicKeySha256||wp.generation!==freeze.generation||wp.pgFencePolicySha256!==digest(policies['pg-container.json'])||wp.runnerPolicySha256!==digest(policies['runner-binding.json'])||wp.productionRunnerPolicySha256!==digest(production))fail('post-clone policy graph mismatch');
  for(const name of names)await install(c.sshAlias,name,policies[name]);
  const writerSha=digest(policies['quarantine.json']),pgSha=digest(policies['pg-container.json']);
  const scopes=[['writers','writer-approval.json',pgSha],['postgres','postgres-approval.json',pgSha],['fence-holder','fence-holder-approval.json',pgSha],['network-fence','network-fence-approval.json',digest(policies['network-fence.json'])],['media-fence','media-fence-approval.json',digest(policies['media-fence.json'])]];
  for(const [scope,name,policySha] of scopes){const draft=await unsigned(signerPath,['--prepare'],{scope,generation:freeze.generation,writerPolicySha256:writerSha,pgPolicySha256:policySha,ownerPublicKeySha256:c.ownerPublicKeySha256});await install(c.sshAlias,name,await signer(signerPath,['--sign'],draft,c.ownerKeyPath));}
  const genesis=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --create-maintenance-genesis')).toString('utf8'));
  if(genesis?.format!=='reader-maintenance-genesis-created/1'||genesis.generation!==freeze.generation||genesis.policySha256!==writerSha||genesis.authorizationGranted!==false)fail('maintenance genesis unconfirmed');
  process.stdout.write(JSON.stringify({format:'reader-clone-provisioned/1',sourceObservation:observed,media:created,postgres:provision,imported,sourceLockHeld:true,automaticRetry:false})+'\n');
  // The child owns the single clone holder and uses only local FD-based Owner
  // signing. The source holder remains alive until the separate cutover path.
  const workflow=spawn(process.execPath,[join(root,'scripts','coordinate-clone-stage.mjs'),c.workflowPath],{stdio:['pipe','pipe','pipe'],env:cleanEnv(),windowsHide:true});
  workflow.stdout.pipe(process.stdout);workflow.stderr.pipe(process.stderr);
  const result=await new Promise((ok,bad)=>{workflow.on('error',bad);workflow.on('exit',(code,signal)=>code===0?ok({code,signal}):bad(new Error('clone workflow stopped; preserve evidence')));});
  if(result.code!==0)fail('clone workflow incomplete');
  // The independent source holder remains live; the reviewed source-release
  // operation, not this coordinator, is responsible for its final shutdown.
  process.stdout.write(JSON.stringify({format:'reader-source-holder-retained/1',automaticRelease:false})+'\n');
 }catch(error){
  // Do not stop the independent systemd holder after uncertain outcomes.
  throw new Error('source holder was not stopped; independently inspect its state; '+error.message);
 }
}
main().catch(e=>{process.stderr.write('Provision stopped; preserve all durable evidence: '+e.message+'\n');process.exitCode=1;});
