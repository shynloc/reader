/** Explicit rehearsal-only release CLI. Default plan reads no files, secrets or environment. */
import {constants,closeSync,fstatSync,readSync} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,parse,resolve,sep} from 'node:path';

type Mode='plan'|'prepare-rehearsal'|'preflight'|'rehearsal-release'|'reconcile';
type Code='invalid_cli_option'|'duplicate_cli_option'|'one_cli_mode_required'|'explicit_inputs_required'|'input_path_refused'|'input_not_private_regular'|'input_changed'|'input_limit'|'input_json_invalid'|'input_read_failed'|'secret_fd_refused'|'secret_fd_unavailable'|'secret_input_invalid'|'release_command_failed';
export class PrivateReleaseCLIError extends Error{constructor(readonly code:Code){super('Private release CLI did not complete ('+code+').');this.name='PrivateReleaseCLIError';}}
function check(value:unknown,code:Code):asserts value{if(!value)throw new PrivateReleaseCLIError(code);}
export type PrivateReleaseCLIOptions={mode:Mode;sourcePackage:string;reviewFile:string;masterFd:3;databaseFd:4;expectedPlanSha256?:string};
export const privateReleaseCLIPlan=Object.freeze({format:'reader-private-release-cli-plan/1',mode:'plan',resourcesStarted:false,environmentRead:false,privateInputsRead:false,productionContacted:false,productionReleaseReady:false,workerStartup:'forbidden',mediaPolicy:'verified-empty-only',
  modes:['prepare-rehearsal','preflight','rehearsal-release','reconcile'],sourcePolicy:'Explicit regular readonly final .rwbfp package plus independent reviewed source identity; packet schema is not its own trust anchor',targetPolicy:'Fresh marked loopback PG16 database reader only, OID/system identifier/version/role and empty media root bound to review',
  secretPolicy:'Original master from inherited FD3 and database password from inherited FD4 only; no argv values or environment',
  applyPolicy:'Explicit reviewed plan SHA; source/target opaque capabilities and lock-before-query recomputation; no automatic commit retry',
  notProven:['Production launcher/container/image/volume/network identity approval','Production maintenance window, actual source freeze or domain activation','Nonempty media restoration']});

export function privateReleaseInputPath(value:string,kind:'source'|'review'){
  check(typeof value==='string'&&value.length>0&&value.length<=2000&&isAbsolute(value)&&!/^[\\/]{2}/.test(value)&&!/[\x00-\x1f]/.test(value)&&!value.slice(parse(value).root.length).split(/[\\/]/).some(part=>!part||part==='.'||part==='..'||/^\.env/i.test(part)||/^(?:credentials?|secrets?|tokens?)\./i.test(part)),'input_path_refused');
  check(kind==='source'?/\.rwbfp$/i.test(value):/\.json$/i.test(value),'input_path_refused');return resolve(value);
}
export function parsePrivateReleaseCLIOptions(args:readonly string[]):PrivateReleaseCLIOptions{
  const result:PrivateReleaseCLIOptions={mode:'plan',sourcePackage:'',reviewFile:'',masterFd:3,databaseFd:4};let mode=false;const seen=new Set<string>();
  for(const arg of args){const key=arg.split('=')[0];check(!seen.has(key),'duplicate_cli_option');seen.add(key);
    if(['--plan','--prepare-rehearsal','--preflight','--rehearsal-release','--reconcile'].includes(arg)){check(!mode,'one_cli_mode_required');mode=true;result.mode=arg.slice(2) as Mode;}
    else if(arg.startsWith('--source-package='))result.sourcePackage=privateReleaseInputPath(arg.slice(17),'source');
    else if(arg.startsWith('--review-file='))result.reviewFile=privateReleaseInputPath(arg.slice(14),'review');
    else if(arg==='--master-fd=3')result.masterFd=3;
    else if(arg==='--database-fd=4')result.databaseFd=4;
    else if(/^--expected-plan-sha256=[a-f0-9]{64}$/.test(arg))result.expectedPlanSha256=arg.slice(23);
    else check(false,'invalid_cli_option');
  }
  if(result.mode==='plan')check(args.every(arg=>arg==='--plan'),'invalid_cli_option');
  else{check(result.sourcePackage&&result.reviewFile&&seen.has('--master-fd')&&seen.has('--database-fd'),'explicit_inputs_required');check(['rehearsal-release','reconcile'].includes(result.mode)?!!result.expectedPlanSha256:result.expectedPlanSha256===undefined,'explicit_inputs_required');}
  return result;
}
const fileStamp=(stat:{dev:bigint;ino:bigint;mode:bigint;nlink:bigint;size:bigint;mtimeNs:bigint;ctimeNs:bigint})=>[stat.dev,stat.ino,stat.mode,stat.nlink,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(':');
async function regularInput(file:string,limit:number){
  const root=parse(file).root;let current=root;
  for(const part of file.slice(root.length).split(sep)){current=join(current,part);const stat=await lstat(current);check(!stat.isSymbolicLink()&&(current===file?stat.isFile():stat.isDirectory()),'input_not_private_regular');}
  const actual=await realpath(file);check(process.platform==='win32'?actual.toLowerCase()===file.toLowerCase():actual===file,'input_not_private_regular');
  const stat=await lstat(file,{bigint:true});check(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1n&&stat.size>0n&&stat.size<=BigInt(limit),'input_limit');
  if(process.platform!=='win32')check((stat.mode&0o022n)===0n&&stat.uid===BigInt(process.getuid!()),'input_not_private_regular');
  return stat;
}
export async function readPrivateReleaseReview(file:string):Promise<unknown>{
  file=privateReleaseInputPath(file,'review');let handle;
  try{const before=await regularInput(file,32*1024*1024);handle=await open(file,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));check(fileStamp(await handle.stat({bigint:true}))===fileStamp(before),'input_changed');
    const buffer=Buffer.alloc(Number(before.size));let position=0;while(position<buffer.length){const {bytesRead}=await handle.read(buffer,position,buffer.length-position,position);check(bytesRead>0,'input_changed');position+=bytesRead;}
    check(fileStamp(await handle.stat({bigint:true}))===fileStamp(before)&&fileStamp(await lstat(file,{bigint:true}))===fileStamp(before),'input_changed');
    try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer));}catch{throw new PrivateReleaseCLIError('input_json_invalid');}
  }catch(error){if(error instanceof PrivateReleaseCLIError)throw error;throw new PrivateReleaseCLIError('input_read_failed');}finally{await handle?.close();}
}
/** The read-only handle is opened only when the explicit command consumes the stream. */
export async function* privateReleasePackageSource(file:string):AsyncGenerator<Uint8Array>{
  file=privateReleaseInputPath(file,'source');let handle;
  try{const before=await regularInput(file,1024*1024*1024+32768+12);handle=await open(file,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));check(fileStamp(await handle.stat({bigint:true}))===fileStamp(before),'input_changed');
    let position=0;while(position<Number(before.size)){const buffer=Buffer.alloc(Math.min(64*1024,Number(before.size)-position)),{bytesRead}=await handle.read(buffer,0,buffer.length,position);check(bytesRead>0,'input_changed');position+=bytesRead;yield buffer.subarray(0,bytesRead);}
    check(fileStamp(await handle.stat({bigint:true}))===fileStamp(before)&&fileStamp(await lstat(file,{bigint:true}))===fileStamp(before),'input_changed');
  }catch(error){if(error instanceof PrivateReleaseCLIError)throw error;throw new PrivateReleaseCLIError('input_read_failed');}finally{await handle?.close();}
}
/** Pipe/file descriptors are inherited; no secret pathname, URL, value or environment is accepted. */
export function readPrivateReleaseSecretFD(fd:number,kind:'master'|'database'):string{
  check(fd===(kind==='master'?3:4),'secret_fd_refused');let result:Buffer|undefined;const chunks:Buffer[]=[];
  try{const stat=fstatSync(fd);
    // Windows inherited libuv pipes report S_IFIFO (4096) while Stats.isFIFO() is false.
    const windowsPipe=process.platform==='win32'&&(stat.mode&0o170000)===0o010000;
    check(stat.isFile()||stat.isFIFO()||stat.isSocket()||windowsPipe,'secret_fd_refused');
    if(stat.isFile()&&process.platform!=='win32')check(stat.nlink===1&&(stat.mode&0o077)===0&&stat.uid===process.getuid!(),'secret_fd_refused');
    let size=0;for(;;){const buffer=Buffer.alloc(4096),count=readSync(fd,buffer,0,buffer.length,null);if(count===0){buffer.fill(0);break;}chunks.push(buffer.subarray(0,count));size+=count;check(size<=30002,'secret_input_invalid');}
    result=Buffer.concat(chunks);let value=new TextDecoder('utf-8',{fatal:true}).decode(result);if(value.endsWith('\n'))value=value.slice(0,-1);if(value.endsWith('\r'))value=value.slice(0,-1);
    check(value.length>=(kind==='master'?32:1)&&value.length<=30000&&!/[\x00\r\n]/.test(value),'secret_input_invalid');return value;
  }catch(error){if(error instanceof PrivateReleaseCLIError)throw error;throw new PrivateReleaseCLIError('secret_fd_unavailable');}finally{for(const chunk of chunks)chunk.fill(0);result?.fill(0);try{closeSync(fd);}catch{}}
}
export function privateReleaseCLIErrorCode(error:unknown){
  if(error instanceof PrivateReleaseCLIError)return error.code;
  const candidate=error as {name?:unknown;code?:unknown};return candidate?.name==='PrivateMigrationReleaseError'&&typeof candidate.code==='string'&&/^[a-z_]{1,80}$/.test(candidate.code)?candidate.code:'release_command_failed';
}
export async function runPrivateReleaseCLI(args:readonly string[]):Promise<unknown>{
  const options=parsePrivateReleaseCLIOptions(args);if(options.mode==='plan')return privateReleaseCLIPlan;
  const review=await readPrivateReleaseReview(options.reviewFile),masterKey=readPrivateReleaseSecretFD(options.masterFd,'master'),databasePassword=readPrivateReleaseSecretFD(options.databaseFd,'database');
  const {runPrivateMigrationReleaseCommand}=await import('../src/lib/workbench/private-migration-release');
  return runPrivateMigrationReleaseCommand({mode:options.mode,source:privateReleasePackageSource(options.sourcePackage),review,masterKey,databasePassword,...(options.expectedPlanSha256?{expectedPlanSha256:options.expectedPlanSha256}:{})});
}

if(process.argv[1]&&/^private-migration-release\.(?:ts|js|cjs)$/.test(basename(process.argv[1]))){
  runPrivateReleaseCLI(process.argv.slice(2)).then(result=>{console.log(JSON.stringify(result,null,2));}).catch(error=>{console.error(JSON.stringify({ok:false,code:privateReleaseCLIErrorCode(error)}));process.exitCode=1;});
}
