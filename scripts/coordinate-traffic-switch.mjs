/** Invoke the fixed host traffic switch, then source release after independent
 * TLS observation. An uncertain or failed step is never retried automatically. */
import {spawn,spawnSync} from 'node:child_process';import {readFileSync,lstatSync,openSync,fstatSync,closeSync,constants} from 'node:fs';import {isAbsolute,dirname,join} from 'node:path';import {pathToFileURL,fileURLToPath} from 'node:url';
import {coordinateSourceRelease,ensureOwnerSigningReady} from './coordinate-source-release.mjs';
const fail=()=>{throw Error('traffic_switch_refused');};
function readClaimCode(path){
 if(typeof path!=='string'||!isAbsolute(path))fail();const entry=lstatSync(path);
 if(!entry.isFile()||entry.isSymbolicLink()||entry.size!==43||(process.platform!=='win32'&&(entry.mode&0o077)!==0))fail();
 if(process.platform==='win32'){
  const helper=join(dirname(fileURLToPath(import.meta.url)),'owner-claim-code.ps1');
  const checked=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-File',helper,'-Action','verify','-TargetPath',path],{stdio:'ignore',windowsHide:true,timeout:10000});
  if(checked.status!==0||checked.error)fail();
 }else{
  const parent=lstatSync(dirname(path));if(!parent.isDirectory()||parent.isSymbolicLink()||(parent.mode&0o077)!==0||parent.uid!==process.getuid?.()||entry.uid!==process.getuid?.())fail();
 }
 const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));try{const first=fstatSync(fd),code=readFileSync(fd,'ascii'),last=fstatSync(fd),after=lstatSync(path);if(![first,last,after].every(s=>s.isFile()&&s.dev===entry.dev&&s.ino===entry.ino&&s.size===43&&s.mtimeMs===entry.mtimeMs&&s.ctimeMs===entry.ctimeMs)||!/^[A-Za-z0-9_-]{43}$/.test(code))fail();return code;}finally{closeSync(fd);}
}
async function hostSwitch(alias,value){return new Promise((ok,no)=>{const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',alias,'python3 -I /usr/local/lib/reader-workbench/host_traffic_switch.py'],{stdio:['pipe','pipe','pipe'],windowsHide:true});let chunks=[],size=0;const timer=setTimeout(()=>{child.kill();no(Error('switch timeout'));},10*60*1000);child.stdout.on('data',b=>{size+=b.length;if(size>8192)child.kill();else chunks.push(b)});child.stderr.resume();child.on('error',()=>{clearTimeout(timer);no(Error('ssh unavailable'));});child.on('close',code=>{clearTimeout(timer);if(code!==0||size>8192)no(Error('switch incomplete'));else ok(JSON.parse(Buffer.concat(chunks).toString('utf8')))});child.stdin.end(JSON.stringify(value)+'\n');});}
export async function coordinateTrafficSwitch(c,onSwitched=()=>{}){
 if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).sort().join(',')!=='expectedOwnerId,ownerClaimCodePath,release,sshAlias,switch'||typeof c.expectedOwnerId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(c.expectedOwnerId)||typeof c.sshAlias!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(c.sshAlias)||!c.switch||!c.release||typeof c.switch!=='object'||typeof c.release!=='object'||Array.isArray(c.switch)||Array.isArray(c.release))fail();
 if(c.release.sshAlias!==c.sshAlias||c.release.nginxConfigPath!==c.switch.nginxPath||c.release.expectedNginxSha256!==c.switch.nginxCandidateSha256||c.release.trafficToken!==c.switch.trafficToken||c.release.hostname!==c.switch.hostname||Object.hasOwn(c.release,'webContainerId')||Object.hasOwn(c.release,'postgresContainerId'))fail();
 await ensureOwnerSigningReady(c.release);
 const claimCode=readClaimCode(c.ownerClaimCodePath);
 const observed=await hostSwitch(c.sshAlias,{...c.switch,ownerClaim:{ownerId:c.expectedOwnerId,code:claimCode}});
 if(observed.format!=='reader-traffic-switched/1'||observed.ownerClaimArmed!==true||observed.sourceLockRetained!==true||observed.nginxSha256!==c.switch.nginxCandidateSha256||![observed.webContainerId,observed.postgresContainerId].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x))||observed.webContainerId===observed.postgresContainerId)fail();
 onSwitched({format:'reader-traffic-switched-source-lock-retained/1',sourceLockRetained:true});
 const released=await coordinateSourceRelease({...c.release,webContainerId:observed.webContainerId,postgresContainerId:observed.postgresContainerId});
 return {format:'reader-cutover-finished/1',trafficSwitched:true,sourceLockReleased:released.sourceLockReleased,oldWritersStarted:false};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{if(process.argv.length!==3)fail();const config=JSON.parse(readFileSync(process.argv[2],'utf8'));const result=await coordinateTrafficSwitch(config,value=>process.stdout.write(JSON.stringify(value)+'\n'));process.stdout.write(JSON.stringify(result)+'\n');}catch{process.stderr.write('{"ok":false,"code":"traffic_switch_incomplete_preserve_state"}\n');process.exitCode=1;}}
