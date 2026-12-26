/** Offline-sign and deliver one observed retirement. No production access unless invoked.
 * Before use, install all reviewed guard entrypoints and separately provision
 * retirement-control only while the old holder and source service are stopped,
 * after confirming its in-progress marker is absent. Never reprovision a marker.
 * This coordinator has no automatic resume: on interruption an operator must
 * reconcile the host marker, fixed inputs, archived files and replay first.
 * Any failed phase retains its evidence; no retry, cleanup or new-window action occurs.
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fail=()=>{throw new Error('retirement_coordination_refused');};
const hash=b=>createHash('sha256').update(b).digest('hex');
const ishash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const scriptDir=dirname(fileURLToPath(import.meta.url));
function exact(x,keys){if(!x||typeof x!=='object'||Array.isArray(x)||Object.keys(x).length!==keys.length||!keys.every(k=>Object.hasOwn(x,k)))fail();}
function canonical(x){
 if(Array.isArray(x))return '['+x.map(canonical).join(',')+']';
 if(x&&typeof x==='object')return '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}';
 if(typeof x==='string'&&/[^\x20-\x7e]/.test(x))fail();
 if(x===null||typeof x==='string'||typeof x==='boolean'||Number.isSafeInteger(x))return JSON.stringify(x);fail();
}
function encoded(x){return Buffer.from(canonical(x)+'\n','ascii');}
function invoke(command,args,input,{keyFd,timeout=120000,max=2*1024*1024}={}){return new Promise((ok,no)=>{
 const p=spawn(command,args,{stdio:['pipe','pipe','pipe',keyFd===undefined?'ignore':keyFd],windowsHide:true});
 let parts=[],size=0,settled=false;const timer=setTimeout(()=>{p.kill();if(!settled){settled=true;no(new Error('operation timed out; preserve remote state'));}},timeout);
 p.stdout.on('data',b=>{size+=b.length;if(size>max)p.kill();else parts.push(b)});p.stderr.resume();p.stdin.on('error',()=>{});
 p.once('error',e=>{clearTimeout(timer);if(!settled){settled=true;no(e)}});
 p.once('close',code=>{clearTimeout(timer);if(settled)return;settled=true;if(code!==0||size>max)return no(new Error('operation failed; preserve remote state'));ok(Buffer.concat(parts));});
 p.stdin.end(input);
});}
function parse(bytes){try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))}catch{fail()}}
const uploadProgram=String.raw`import os,stat,sys,hashlib
name=sys.argv[1]; expected=sys.argv[2]
allowed=('retire-window.json','retire-window-manifest.json','retire-window-approval.json','retire-window-completion.json')
if name not in allowed or len(expected)!=64: raise RuntimeError('invalid input')
fd=os.open('/etc/reader-workbench',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 s=os.fstat(fd)
 if (s.st_uid,s.st_gid,stat.S_IMODE(s.st_mode))!=(0,0,0o700):raise RuntimeError('directory changed')
 data=sys.stdin.buffer.read(1048577)
 if not data or len(data)>1048576 or hashlib.sha256(data).hexdigest()!=expected:raise RuntimeError('input mismatch')
 out=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=fd)
 try:
  v=memoryview(data)
  while v:v=v[os.write(out,v):]
  os.fchmod(out,0o600);os.fsync(out)
 finally:os.close(out)
 os.fsync(fd);print('installed')
finally:os.close(fd)`;
const [mode,configPath]=process.argv.slice(2);
if(!['--observe','--execute'].includes(mode)||!configPath||process.argv.length!==4)fail();
const config=parse(readFileSync(configPath));exact(config,['sshAlias','ownerKeyPath','ownerPublicKeySha256','nginxOriginalSha256','outputDirectory']);
if(!/^[A-Za-z0-9_.-]{1,100}$/.test(config.sshAlias)||!ishash(config.ownerPublicKeySha256)||!ishash(config.nginxOriginalSha256)||!isAbsolute(config.ownerKeyPath)||!isAbsolute(config.outputDirectory))fail();
const qa=resolve(process.cwd(),'qa'),out=resolve(config.outputDirectory),rel=relative(qa,out);
if(!rel||rel.startsWith('..')||isAbsolute(rel)||realpathSync(dirname(out))!==dirname(out))fail();
const keyStat=lstatSync(config.ownerKeyPath);if(!keyStat.isFile()||keyStat.isSymbolicLink()||keyStat.nlink!==1)fail();
mkdirSync(out,{mode:0o700});
const ssh=['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',config.sshAlias];
const entry='python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py ';
async function host(arg,timeout){return parse(await invoke('ssh',[...ssh,entry+arg],Buffer.alloc(0),{timeout}));}
async function upload(name,bytes){
 const program=Buffer.from(uploadProgram).toString('base64');
 const remote=`python3 -c "import base64;exec(base64.b64decode('${program}'))" ${name} ${hash(bytes)}`;
 const result=(await invoke('ssh',[...ssh,remote],bytes,{timeout:60000,max:1024})).toString('ascii').trim();if(result!=='installed')fail();
}
function local(name,bytes){writeFileSync(join(out,name),bytes,{flag:'wx',mode:0o600});}
const candidate=await host('--observe-retirement '+config.nginxOriginalSha256,120000);
if(candidate?.format!=='reader-window-retirement-candidate/1'||candidate.authorizationGranted!==false||!candidate.policy||!candidate.manifest||typeof candidate.nftBase64!=='string')fail();
const policy=candidate.policy,manifest=candidate.manifest,review=policy.review;
if(review?.ownerPublicKeySha256!==config.ownerPublicKeySha256||hash(encoded(manifest))!==review.archiveManifestSha256||hash(Buffer.from(candidate.nftBase64,'base64'))!==review.nftSnapshotSha256)fail();
local('policy.json',encoded(policy));local('manifest.json',encoded(manifest));
process.stdout.write(JSON.stringify({phase:'observed',oldGeneration:review.oldGeneration,authorizationGranted:false})+'\n');
if(mode==='--observe')process.exit(0);
async function sign(phase,completion){
 const fd=openSync(config.ownerKeyPath,'r');try{return parse(await invoke(process.execPath,[join(scriptDir,'sign-window-retirement.mjs')],Buffer.from(JSON.stringify({phase,policy,completion,ownerPublicKeySha256:config.ownerPublicKeySha256})),{keyFd:fd,timeout:30000,max:16384}));}finally{closeSync(fd);}
}
const initial=await sign('initial',null);local('initial-approval.json',Buffer.from(JSON.stringify(initial)+'\n'));
await upload('retire-window.json',encoded(policy));await upload('retire-window-manifest.json',encoded(manifest));await upload('retire-window-approval.json',Buffer.from(JSON.stringify(initial)+'\n'));
const prepared=await host('--prepare-retirement',900000);
if(prepared?.format!=='reader-window-retirement-completion-candidate/1'||canonical(prepared.policy)!==canonical(policy)||prepared.requiresOwnerCompletionSignature!==true||prepared.newWindowAuthorized!==false)fail();
local('completion.json',encoded(prepared.completion));process.stdout.write(JSON.stringify({phase:'archive-prepared',oldGeneration:review.oldGeneration})+'\n');
const completion=await sign('completion',prepared.completion);local('completion-approval.json',Buffer.from(JSON.stringify(completion)+'\n'));
await upload('retire-window-completion.json',encoded(prepared.completion));await upload('retire-window-approval.json',Buffer.from(JSON.stringify(completion)+'\n'));
const final=await host('--finalize-retirement',900000);
if(final?.format!=='reader-window-retirement-finalized/1'||final.oldGeneration!==review.oldGeneration||final.newWindowAuthorized!==false)fail();
process.stdout.write(JSON.stringify(final)+'\n');
