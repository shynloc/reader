/** Local helper: load the existing master from Next's local configuration,
 * pass it only over the reviewed media helper's FD 3, and never print it. */
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {resolve,join} from 'node:path';
const fail=()=>{throw new Error('local media plan refused');};
async function main(){
 if(process.argv.length!==2)fail();let data=Buffer.alloc(0);
 for await(const chunk of process.stdin){data=Buffer.concat([data,Buffer.from(chunk)]);if(data.length>16384)fail();}
 const v=JSON.parse(data.toString('utf8'));
 const keys=['projectRoot','releaseDirectory','candidatePath','candidateSha256','sourcePackagePath','envelopePath','decisionPath','stageParent','outputPath'];
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join(',')!==keys.sort().join(',')||keys.some(k=>typeof v[k]!=='string'||!v[k])||!/^[a-f0-9]{64}$/.test(v.candidateSha256))fail();
 const require=createRequire(join(resolve(v.projectRoot),'package.json'));
 delete process.env.WB_MASTER_KEY;
 require('@next/env').loadEnvConfig(resolve(v.projectRoot),true,{info(){},error(){}});
 const master=Buffer.from(process.env.WB_MASTER_KEY||'','utf8');delete process.env.WB_MASTER_KEY;
 if(master.length<32||master.length>30000||master.includes(0)||master.includes(10)||master.includes(13)){master.fill(0);fail();}
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMDRIVE|PROGRAMDATA|ALLUSERSPROFILE|PROGRAMFILES)$/i.test(k)));
 try{
  const args=[join(resolve(v.releaseDirectory),'scripts','production-media-review.js'),v.candidatePath,v.candidateSha256,v.sourcePackagePath,v.envelopePath,v.decisionPath,v.stageParent,v.outputPath];
  const result=await new Promise((ok,bad)=>{
   const child=spawn(process.execPath,args,{stdio:['ignore','pipe','pipe','pipe'],env,windowsHide:true});let out=[];let size=0;
   const timer=setTimeout(()=>{child.kill();bad(new Error('media helper timed out'));},300000);
   child.on('error',error=>{clearTimeout(timer);bad(error);});
   child.stdout.on('data',bytes=>{size+=bytes.length;if(size>16384)child.kill();else out.push(bytes);});
   child.stderr.on('data',()=>{});
   child.on('close',code=>{clearTimeout(timer);if(code!==0||size>16384)bad(new Error('media helper refused'));else ok(Buffer.concat(out));});
   child.stdio[3].end(master);
  });
  const parsed=JSON.parse(result.toString('utf8'));
  if(parsed?.ok!==true||parsed.authorization!=='not-granted'||!/^[a-f0-9]{64}$/.test(parsed.planSha256)||!/^[a-f0-9]{64}$/.test(parsed.bytesSha256))fail();
  process.stdout.write(JSON.stringify(parsed)+'\n');
 }finally{master.fill(0);}
}
main().catch(()=>{process.stderr.write('{"ok":false,"code":"local_media_plan_refused"}\n');process.exitCode=1;});
