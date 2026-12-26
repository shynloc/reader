/** Source-lock release only after a separately completed, observed traffic switch.
 * Key is passed to the existing local Owner signer on FD 3; never over SSH. */
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,openSync,closeSync,lstatSync,statSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
const fail=()=>{throw Error('source_release_refused');};const hash=b=>createHash('sha256').update(b).digest('hex');
const ishash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)&&!/^0+$/.test(v), quote=x=>"'"+x.replaceAll("'","'\\''")+"'", compact=x=>Buffer.from(JSON.stringify(x)+'\n');
const observeTraffic=String.raw`
import os,sys,stat,hashlib,subprocess,json,re
if len(sys.argv)!=5: raise RuntimeError('invalid observation')
path,digest,token,hostname=sys.argv[1:]
if not re.fullmatch(r'/etc/nginx/conf\.d/[a-z0-9.-]+\.conf',path) or not re.fullmatch(r'[a-f0-9]{64}',digest) or not re.fullmatch(r'[a-f0-9]{32,64}',token) or not re.fullmatch(r'[a-z0-9.-]+',hostname): raise RuntimeError('invalid observation')
p=os.lstat(path)
if not stat.S_ISREG(p.st_mode) or stat.S_ISLNK(p.st_mode) or p.st_uid!=0 or p.st_gid!=0 or p.st_nlink!=1 or p.st_mode&0o022: raise RuntimeError('untrusted configuration')
fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC)
try:
 b=os.fstat(fd);data=b''
 while True:
  piece=os.read(fd,65536)
  if not piece:break
  data+=piece
  if len(data)>1048576:raise RuntimeError('configuration too large')
 a=os.fstat(fd);q=os.stat(path,follow_symlinks=False)
 if any(getattr(b,k)!=getattr(a,k) or getattr(b,k)!=getattr(q,k) for k in ('st_dev','st_ino','st_size','st_mtime_ns','st_ctime_ns')) or hashlib.sha256(data).hexdigest()!=digest:raise RuntimeError('configuration changed')
finally:os.close(fd)
r=subprocess.run(['/usr/bin/curl','--silent','--show-error','--noproxy','*','--max-time','12','--resolve',hostname+':443:127.0.0.1','--output','/dev/null','--dump-header','-','https://'+hostname+'/'],stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=15,check=False)
if r.returncode!=0 or len(r.stdout)>32768:raise RuntimeError('https observation failed')
lines=r.stdout.decode('iso-8859-1').splitlines();statuses=[x for x in lines if x.startswith('HTTP/')]
markers=[x.split(':',1)[1].strip() for x in lines if ':' in x and x.split(':',1)[0].lower()=='x-reader-cutover']
if not statuses or not re.match(r'^HTTP/\S+ [23]\d\d(?: |$)',statuses[-1]) or markers!=[token]:raise RuntimeError('traffic not proven')
print(json.dumps({'format':'reader-local-traffic-observation/1','configSha256':digest,'markerMatched':True,'tlsVerified':True},separators=(',',':')))
`;
const installer=String.raw`
import os,sys,stat,hashlib
if os.geteuid()!=0 or len(sys.argv)!=2 or sys.argv[1] not in ('source-release.json','source-release-approval.json'):raise RuntimeError('invalid target')
fds=[]
try:
 d=os.open('/',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC);fds.append(d)
 for segment in ('etc','reader-workbench'):
  d=os.open(segment,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=d);fds.append(d);st=os.fstat(d)
  if st.st_uid!=0 or st.st_gid!=0 or st.st_mode&0o022:raise RuntimeError('untrusted directory')
 data=sys.stdin.buffer.read(8193)
 if not 0<len(data)<=8192:raise RuntimeError('invalid input')
 f=os.open(sys.argv[1],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=d)
 try:
  os.fchown(f,0,0);os.fchmod(f,0o600);view=memoryview(data)
  while view:
   n=os.write(f,view)
   if n<=0:raise RuntimeError('write failed')
   view=view[n:]
  os.fsync(f)
 finally:os.close(f)
 os.fsync(d);print(hashlib.sha256(data).hexdigest())
finally:
 for f in reversed(fds):os.close(f)
`;
async function run(command,args,input,extra=[]){return new Promise((yes,no)=>{const child=spawn(command,args,{stdio:['pipe','pipe','pipe',...extra],windowsHide:true}),out=[];let size=0;const timer=setTimeout(()=>{child.kill();no(Error('subprocess timed out'));},30000);child.stdout.on('data',b=>{size+=b.length;if(size>32768)child.kill();else out.push(b);});child.on('error',()=>{clearTimeout(timer);no(Error('subprocess unavailable'));});child.on('close',code=>{clearTimeout(timer);code===0&&size<=32768?yes(Buffer.concat(out)):no(Error('subprocess refused'));});child.stderr.resume();child.stdin.end(input);});}
async function remote(alias,command,input=Buffer.alloc(0)){return run('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',alias,command],input);}
async function traffic(c){const cmd='python3 -I -c '+quote(observeTraffic)+' '+[c.nginxConfigPath,c.expectedNginxSha256,c.trafficToken,c.hostname].map(quote).join(' ');const value=JSON.parse((await remote(c.sshAlias,cmd)).toString('utf8'));if(value.format!=='reader-local-traffic-observation/1'||value.configSha256!==c.expectedNginxSha256||value.markerMatched!==true||value.tlsVerified!==true)fail();return value;}
async function candidate(c){const cmd='python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --observe-source-release '+c.webContainerId+' '+c.postgresContainerId+' --operator-confirmed';const value=JSON.parse((await remote(c.sshAlias,cmd)).toString('utf8'));if(value.format!=='reader-source-release-candidate/1'||value.releaseAuthorized!==false||!value.policy||value.policy.web?.containerId!==c.webContainerId||value.policy.postgres?.containerId!==c.postgresContainerId)fail();return value.policy;}
async function install(c,name,bytes){const got=await remote(c.sshAlias,'python3 -I -c '+quote(installer)+' '+quote(name),bytes);if(got.toString('ascii').trim()!==hash(bytes))fail();}
export function validateSourceReleaseConfig(c,{allowMissingIds=false}={}){
 const keys=['sshAlias','ownerKeyPath','ownerPublicKeyPath','expectedOwnerSha256','writerPolicyPath','nginxConfigPath','expectedNginxSha256','trafficToken','hostname',...(allowMissingIds?[]:['webContainerId','postgresContainerId'])];
 if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).length!==keys.length||!keys.every(k=>typeof c[k]==='string'&&c[k])||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(c.sshAlias)||!ishash(c.expectedOwnerSha256)||!ishash(c.expectedNginxSha256)||!allowMissingIds&&(!['webContainerId','postgresContainerId'].every(k=>ishash(c[k]))||c.webContainerId===c.postgresContainerId)||!/^[a-f0-9]{32,64}$/.test(c.trafficToken)||!/^[a-z0-9.-]+$/.test(c.hostname))fail();
 for(const key of ['ownerKeyPath','ownerPublicKeyPath','writerPolicyPath'])if(lstatSync(c[key]).isSymbolicLink()||!statSync(c[key]).isFile())fail();
 const pub=readFileSync(c.ownerPublicKeyPath),writerBytes=readFileSync(c.writerPolicyPath),writer=JSON.parse(writerBytes);if(pub.length!==44||hash(pub)!==c.expectedOwnerSha256||writer.ownerPublicKeySha256!==c.expectedOwnerSha256||!ishash(writer.generation))fail();
 return {writer,writerBytes};
}
export async function ensureOwnerSigningReady(c){
 const {writer,writerBytes}=validateSourceReleaseConfig(c,{allowMissingIds:true}),signer=fileURLToPath(new URL('./sign-host-quarantine-review.mjs',import.meta.url));
 const draft={scope:'source-release',generation:writer.generation,writerPolicySha256:hash(writerBytes),pgPolicySha256:c.expectedNginxSha256,ownerPublicKeySha256:c.expectedOwnerSha256};
 const prepared=JSON.parse((await run(process.execPath,[signer,'--prepare'],compact(draft))).toString('utf8'));const fd=openSync(c.ownerKeyPath,'r');try{await run(process.execPath,[signer,'--sign'],compact(prepared),[fd]);}finally{closeSync(fd);}
}
export async function coordinateSourceRelease(c){
 const {writer,writerBytes}=validateSourceReleaseConfig(c);
 await traffic(c);const policy=await candidate(c);if(policy.generation!==writer.generation||policy.writerPolicySha256!==hash(writerBytes)||policy.operatorConfirmedTrafficOnTarget!==true)fail();
 const bytes=compact(policy),draft={scope:'source-release',generation:writer.generation,writerPolicySha256:hash(writerBytes),pgPolicySha256:hash(bytes),ownerPublicKeySha256:c.expectedOwnerSha256};
 const signer=fileURLToPath(new URL('./sign-host-quarantine-review.mjs',import.meta.url));const prepared=JSON.parse((await run(process.execPath,[signer,'--prepare'],compact(draft))).toString('utf8'));const fd=openSync(c.ownerKeyPath,'r');let signed;try{signed=JSON.parse((await run(process.execPath,[signer,'--sign'],compact(prepared),[fd])).toString('utf8'));}finally{closeSync(fd);}
 await traffic(c);if(JSON.stringify(await candidate(c))!==JSON.stringify(policy))fail();await install(c,'source-release.json',bytes);await install(c,'source-release-approval.json',compact(signed));await traffic(c);if(JSON.stringify(await candidate(c))!==JSON.stringify(policy))fail();
 const result=JSON.parse((await remote(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --release-source')).toString('utf8'));if(result.sourceLockReleased!==true||result.oldWritersStarted!==false||result.trafficSwitchedByThisAction!==false)fail();return {format:'reader-source-release-coordinated/1',sourceLockReleased:true,oldWritersStarted:false,trafficIndependentlyObserved:true};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{if(process.argv.length!==3)fail();const config=JSON.parse(readFileSync(process.argv[2],'utf8'));const result=await coordinateSourceRelease(config);process.stdout.write(JSON.stringify(result)+'\n');}catch{process.stderr.write('{"ok":false,"code":"source_release_refused"}\n');process.exitCode=1;}}
