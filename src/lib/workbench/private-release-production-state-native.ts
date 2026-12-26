/** Fixed production state I/O. This module never accepts a caller-supplied path or adapter. */
import {constants} from 'node:fs';
import {lstat,open,readdir,readFile,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
export const PRODUCTION_RELEASE_STATE_ROOT='/run/reader-release-state' as const;
type Code='invalid_state_review'|'state_identity_changed'|'state_unavailable'|'nonce_claim_invalid'|'operation_busy'|'lease_invalid'|'journal_invalid'|'journal_exists';
export class ProductionReleaseStateError extends Error{constructor(readonly code:Code){super('Production release state refused ('+code+').');this.name='ProductionReleaseStateError';}toJSON(){return {code:this.code};}}
function check(value:unknown,code:Code):asserts value{if(!value)throw new ProductionReleaseStateError(code);}
const MARKER='.reader-production-release-state';
const sha=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
export type ProductionStateFsFacts=Readonly<{canonicalPath:string;device:string;inode:string;uid:number;gid:number;mode:number;directory:boolean;symlink:boolean;markerRegular:boolean;markerSymlink:boolean;markerLinks:number;markerUid:number;markerGid:number;markerMode:number;markerSha256:string;marker:string;mountPoint:string;filesystem:string;readWrite:boolean;runtimeUid:number;runtimeGid:number}>;
/** Internal shape of the fixed native filesystem implementation. */
export type ProductionStateIO={inspect:()=>Promise<ProductionStateFsFacts>;list:()=>Promise<string[]>;read:(name:string)=>Promise<Buffer|null>;create:(name:string,bytes:Buffer)=>Promise<boolean>;confirm:(name:string,expectedSha256:string,root:Readonly<{device:string;inode:string}>)=>Promise<void>};
const safeName=(name:string)=>name===MARKER||/^(?:nonce-[a-f0-9]{64}|lease-\d{10}|(?:pending|terminal|media-intent|media-plan|media-reconcile|topic-review|topic-signature|topic-intent|topic-pending|topic-execution|topic-precommit|topic-commit|topic-authorization|topic-attempt|topic-sequence-intent|topic-sequence-done|topic-media-joint|topic-media-intent)-[a-f0-9-]{36}|media-manifest-[a-f0-9-]{36}-(?:before|after)-\d{6}|media-phase-[a-f0-9-]{36}-\d{6}|topic-(?:projection|media-plan)-[a-f0-9-]{36}-\d{6})\.json$/.test(name);
const pathFor=(name:string)=>{check(safeName(name),'state_unavailable');return PRODUCTION_RELEASE_STATE_ROOT+'/'+name;};
async function regularRead(name:string):Promise<Buffer|null>{
  try{const path=pathFor(name),stat=await lstat(path,{bigint:true});check(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1n&&stat.uid===100n&&stat.gid===101n&&(stat.mode&0o777n)===0o600n&&stat.size>0n&&stat.size<=131072n,'state_identity_changed');const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const current=await handle.stat({bigint:true});check(current.dev===stat.dev&&current.ino===stat.ino&&current.size===stat.size,'state_identity_changed');return await handle.readFile();}finally{await handle.close();}}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
}
const nativeIO:ProductionStateIO=Object.freeze({
  async inspect(){
    check(process.platform==='linux','state_unavailable');const root=PRODUCTION_RELEASE_STATE_ROOT,stat=await lstat(root,{bigint:true}),markerStat=await lstat(pathFor(MARKER),{bigint:true}),bytes=await regularRead(MARKER);check(bytes,'state_unavailable');
    const mount=(await readFile('/proc/self/mountinfo','utf8')).split('\n').map(line=>line.split(' ')).find(parts=>parts[4]===root);check(mount,'state_identity_changed');const separator=mount.indexOf('-');
    return {canonicalPath:await realpath(root),device:String(stat.dev),inode:String(stat.ino),uid:Number(stat.uid),gid:Number(stat.gid),mode:Number(stat.mode&0o777n),directory:stat.isDirectory(),symlink:stat.isSymbolicLink(),markerRegular:markerStat.isFile(),markerSymlink:markerStat.isSymbolicLink(),markerLinks:Number(markerStat.nlink),markerUid:Number(markerStat.uid),markerGid:Number(markerStat.gid),markerMode:Number(markerStat.mode&0o777n),markerSha256:sha(bytes),marker:bytes.toString('utf8'),mountPoint:mount[4],filesystem:mount[separator+1],readWrite:mount[5].split(',').includes('rw'),runtimeUid:process.getuid!(),runtimeGid:process.getgid!()};
  },
  list:()=>readdir(PRODUCTION_RELEASE_STATE_ROOT),read:regularRead,
  async confirm(name,expectedSha256,root){
    const directory=await open(PRODUCTION_RELEASE_STATE_ROOT,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{
      const dir=await directory.stat({bigint:true});check(dir.isDirectory()&&String(dir.dev)===root.device&&String(dir.ino)===root.inode&&dir.uid===100n&&dir.gid===101n&&(dir.mode&0o777n)===0o700n,'state_identity_changed');
      const path=pathFor(name),before=await lstat(path,{bigint:true});check(before.dev===dir.dev&&before.isFile()&&!before.isSymbolicLink()&&before.nlink===1n&&before.uid===100n&&before.gid===101n&&(before.mode&0o777n)===0o600n&&before.size>0n&&before.size<=131072n,'state_identity_changed');
      const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const current=await handle.stat({bigint:true});check(current.dev===before.dev&&current.ino===before.ino&&current.size===before.size&&current.isFile()&&current.nlink===1n&&current.uid===100n&&current.gid===101n&&(current.mode&0o777n)===0o600n,'state_identity_changed');check(sha(await handle.readFile())===expectedSha256,'state_identity_changed');await handle.sync();const confirmed=Buffer.alloc(Number(current.size));let offset=0;while(offset<confirmed.length){const {bytesRead}=await handle.read(confirmed,offset,confirmed.length-offset,offset);check(bytesRead>0,'state_identity_changed');offset+=bytesRead;}check(sha(confirmed)===expectedSha256,'state_identity_changed');const after=await lstat(path,{bigint:true});check(after.dev===current.dev&&after.ino===current.ino&&after.size===current.size&&after.nlink===1n&&after.uid===100n&&after.gid===101n&&(after.mode&0o777n)===0o600n,'state_identity_changed');}finally{await handle.close();}
      await directory.sync();const after=await lstat(PRODUCTION_RELEASE_STATE_ROOT,{bigint:true});check(after.isDirectory()&&!after.isSymbolicLink()&&after.dev===dir.dev&&after.ino===dir.ino,'state_identity_changed');
    }finally{await directory.close();}
  },
  async create(name,bytes){
    let handle;try{handle=await open(pathFor(name),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')return false;throw error;}
    try{await handle.writeFile(bytes);await handle.sync();const stat=await handle.stat({bigint:true});check(stat.isFile()&&stat.nlink===1n&&stat.uid===100n&&stat.gid===101n&&(stat.mode&0o777n)===0o600n,'state_identity_changed');}finally{await handle.close();}
    const directory=await open(PRODUCTION_RELEASE_STATE_ROOT,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await directory.sync();}finally{await directory.close();}return true;
  }
});
export function getNativeProductionStateIO():ProductionStateIO{return nativeIO;}
