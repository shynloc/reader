/** Observe an early source-frozen failure, then optionally submit a distinct
 * Owner-approved recovery. Key is opened locally and inherited only as FD 3. */
import {spawn} from 'node:child_process';import {createHash} from 'node:crypto';import {readFileSync,lstatSync,statSync,openSync,closeSync} from 'node:fs';import {fileURLToPath,pathToFileURL} from 'node:url';
const fail=()=>{throw Error('early_recovery_refused')},sha=x=>createHash('sha256').update(x).digest('hex'),compact=x=>Buffer.from(JSON.stringify(x)+'\n'),quote=x=>"'"+x.replaceAll("'","'\\''")+"'";
const install=String.raw`
import os,sys,stat,hashlib
if os.geteuid()!=0 or len(sys.argv)!=2 or sys.argv[1] not in ('early-recovery.json','restart-restore-approval.json'):raise RuntimeError('invalid')
fds=[]
try:
 d=os.open('/',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC);fds.append(d)
 for name in ('etc','reader-workbench'):
  d=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=d);fds.append(d);s=os.fstat(d)
  if s.st_uid!=0 or s.st_gid!=0 or s.st_mode&0o022:raise RuntimeError('untrusted')
 b=sys.stdin.buffer.read(16385)
 if not 0<len(b)<=16384:raise RuntimeError('invalid')
 f=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=d)
 try:
  os.fchown(f,0,0);os.fchmod(f,0o600);v=memoryview(b)
  while v:
   n=os.write(f,v)
   if n<=0:raise RuntimeError('write failed')
   v=v[n:]
  os.fsync(f)
 finally:os.close(f)
 os.fsync(d);print(hashlib.sha256(b).hexdigest())
finally:
 for f in reversed(fds):os.close(f)
`;
async function run(command,args,input,extra=[],timeout=240000){return await new Promise((ok,no)=>{const p=spawn(command,args,{stdio:['pipe','pipe','pipe',...extra],windowsHide:true}),out=[];let n=0;const timer=setTimeout(()=>{p.kill();no(Error('timeout'));},timeout);p.stdout.on('data',b=>{n+=b.length;if(n>65536)p.kill();else out.push(b)});p.stderr.resume();p.on('error',()=>{clearTimeout(timer);no(Error('unavailable'))});p.on('close',code=>{clearTimeout(timer);code===0&&n<=65536?ok(Buffer.concat(out)):no(Error('refused'))});p.stdin.end(input)});}
async function remote(c,command,input=Buffer.alloc(0)){return run('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',c.sshAlias,command],input);}
function valid(c){const keys=['sshAlias','ownerKeyPath','ownerPublicKeyPath','expectedOwnerSha256','nginxOriginalSha256','pausePath','backupPath'];if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).length!==keys.length||!keys.every(k=>typeof c[k]==='string'&&c[k])||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(c.sshAlias)||!['expectedOwnerSha256','nginxOriginalSha256'].every(k=>/^[a-f0-9]{64}$/.test(c[k]))||!/^\/root\/reader-workbench-cutover-[a-f0-9]{32}\/hermes-pause-window\.json$/.test(c.pausePath)||c.backupPath!==c.pausePath.replace(/hermes-pause-window\.json$/,'hermes-jobs-before-pause.json'))fail();for(const key of ['ownerKeyPath','ownerPublicKeyPath'])if(lstatSync(c[key]).isSymbolicLink()||!statSync(c[key]).isFile())fail();const pub=readFileSync(c.ownerPublicKeyPath);if(pub.length!==44||sha(pub)!==c.expectedOwnerSha256)fail();}
async function observe(c){const cmd='python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --observe-early-recovery '+[c.nginxOriginalSha256,c.pausePath,c.backupPath].map(quote).join(' '),value=JSON.parse((await remote(c,cmd)).toString('utf8'));if(value.format!=='reader-early-recovery-candidate/1'||value.authorizationGranted!==false||value.policy?.ownerPublicKeySha256!==c.expectedOwnerSha256||value.policy?.nginxOriginalSha256!==c.nginxOriginalSha256||!/^[a-f0-9]{64}$/.test(value.policy?.windowPolicySha256||'')||!/^[a-f0-9]{64}$/.test(value.policy?.generation||''))fail();return value.policy;}
async function put(c,name,bytes){const got=await remote(c,'python3 -I -c '+quote(install)+' '+quote(name),bytes);if(got.toString('ascii').trim()!==sha(bytes))fail();}
export async function coordinateEarlyRecovery(c,execute=false){valid(c);const policy=await observe(c);if(!execute)return {format:'reader-early-recovery-observed/1',authorizationGranted:false,generation:policy.generation,sourceFrozen:true,cloneAndSourceEqual:true};
 const bytes=compact(policy),draft={scope:'restart-restore',generation:policy.generation,writerPolicySha256:policy.windowPolicySha256,pgPolicySha256:sha(bytes),ownerPublicKeySha256:c.expectedOwnerSha256};
 const signer=fileURLToPath(new URL('./sign-host-quarantine-review.mjs',import.meta.url));const prepared=JSON.parse((await run(process.execPath,[signer,'--prepare'],compact(draft))).toString('utf8'));const fd=openSync(c.ownerKeyPath,'r');let signed;try{signed=JSON.parse((await run(process.execPath,[signer,'--sign'],compact(prepared),[fd])).toString('utf8'));}finally{closeSync(fd)}
 if(JSON.stringify(await observe(c))!==JSON.stringify(policy))fail();await put(c,'early-recovery.json',bytes);await put(c,'restart-restore-approval.json',compact(signed));
 const result=JSON.parse((await remote(c,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --execute-early-recovery')).toString('utf8'));if(result.format!=='reader-early-recovery-complete/1'||result.oldWebStarted!==true||result.sourceLockReleased!==true||result.cloneStopped!==true||result.hermesResumed!==true||result.trafficChanged!==false)fail();return result;}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{if(process.argv.length!==4||!['--observe','--execute'].includes(process.argv[2]))fail();const c=JSON.parse(readFileSync(process.argv[3],'utf8')),result=await coordinateEarlyRecovery(c,process.argv[2]==='--execute');process.stdout.write(JSON.stringify(result)+'\n');}catch{process.stderr.write('{"ok":false,"code":"early_recovery_refused_preserve_state"}\n');process.exitCode=1;}}
