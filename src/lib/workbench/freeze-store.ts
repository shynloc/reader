import {constants,type BigIntStats} from 'node:fs';
import {lstat,link,mkdir,open,readdir,realpath,unlink} from 'node:fs/promises';
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {dirname,isAbsolute,join,parse,resolve} from 'node:path';

export type FreezeSourceIdentity={sourceId:string;bootId:string;instanceId:string};
export type FreezeSnapshotBinding={artifactId:string;cipherSha256:string;plaintextSha256:string;databaseSha256:string;schemaSha256:string};
export type FreezeZeroCounts={operations:0;database:0;worker:0;media:0};
export type FreezeDrainEvidence={drainedAt:string;counts:FreezeZeroCounts};
export type FreezeStoreStage='draining'|'snapshotting'|'closing'|'failed';
export type FreezeIntent=FreezeSourceIdentity&{format:'reader-freeze-intent/1';jobId:string;startedAt:string;mac:string};
export type FreezeFinalReceipt=FreezeSourceIdentity&{format:'reader-final-freeze-receipt/1';jobId:string;startedAt:string;drainedAt:string;closedAt:string;snapshot:FreezeSnapshotBinding;counts:FreezeZeroCounts;mac:string};
export type FreezeStoreReadReason='in_progress'|'closed'|'incomplete_state'|'invalid_state'|'source_mismatch'|'storage_unavailable';
export type FreezeStoreState={state:'open'}|{state:'sealed';reason:FreezeStoreReadReason;stage?:'intent'|FreezeStoreStage|'closed';intent?:FreezeIntent;receipt?:FreezeFinalReceipt};
export type FreezeStoreDurability='file-and-directory-fsync'|'file-fsync-windows-directory-sync-unavailable';
type FileStat=BigIntStats;
export type FreezeStoreHandle={stat():Promise<FileStat>;read(buffer:Buffer,offset:number,length:number,position:number):Promise<{bytesRead:number}>;write(buffer:Buffer,offset:number,length:number,position:number):Promise<{bytesWritten:number}>;sync():Promise<void>;close():Promise<void>};
export type FreezeStoreIO={lstat(path:string):Promise<FileStat>;realpath(path:string):Promise<string>;readdir(path:string):Promise<string[]>;mkdir(path:string,mode:number):Promise<void>;open(path:string,flags:number,mode:number):Promise<FreezeStoreHandle>;link(from:string,to:string):Promise<void>;unlink(path:string):Promise<void>;syncDirectory(path:string):Promise<void>};
export const freezeStoreNodeIO:FreezeStoreIO={
  lstat:path=>lstat(path,{bigint:true}),realpath,readdir,mkdir:async(path,mode)=>{await mkdir(path,{mode});},link,unlink,
  async open(path,flags,mode){const handle=await open(path,flags,mode);return {stat:()=>handle.stat({bigint:true}),read:(buffer,offset,length,position)=>handle.read(buffer,offset,length,position),write:(buffer,offset,length,position)=>handle.write(buffer,offset,length,position),sync:()=>handle.sync(),close:()=>handle.close()};},
  // Node does not expose a portable Windows directory FlushFileBuffers operation.
  // Windows receipts still require file fsync; callers must not claim POSIX directory durability.
  async syncDirectory(path){if(process.platform==='win32')return;const handle=await open(path,constants.O_RDONLY|constants.O_DIRECTORY);try{await handle.sync();}finally{await handle.close();}},
};
export type CreateFreezeStoreOptions={privateRoot:string;masterKey:string;source:FreezeSourceIdentity;io?:Partial<FreezeStoreIO>;now?:()=>string};
export type FinishFreezeInput={jobId:string;snapshot:FreezeSnapshotBinding;drained:FreezeDrainEvidence;close:()=>Promise<void>;signal?:AbortSignal;closeTimeoutMs?:number};
export interface FreezeStore {
  readonly durability?:FreezeStoreDurability;
  read():Promise<FreezeStoreState>;
  beginIntent(input:{jobId:string;startedAt:string}):Promise<FreezeIntent>;
  persistStage(input:{jobId:string;stage:FreezeStoreStage;at:string}):Promise<void>;
  finish(input:FinishFreezeInput):Promise<FreezeFinalReceipt>;
}
type Code='invalid_options'|'store_sealed'|'storage_unavailable'|'integrity_failed'|'job_mismatch'|'invalid_stage'|'close_failed'|'close_timeout'|'cancelled';
const CODES=new Set<Code>(['invalid_options','store_sealed','storage_unavailable','integrity_failed','job_mismatch','invalid_stage','close_failed','close_timeout','cancelled']);
export class FreezeStoreError extends Error {constructor(readonly code:Code){super('Freeze state operation failed ('+code+').');this.name='FreezeStoreError';}toJSON(){return {code:this.code};}}
const fail=(code:Code):never=>{throw new FreezeStoreError(code);};
function check(value:unknown,code:Code='invalid_options'):asserts value {if(!value)fail(code);}
const safe=(error:unknown)=>error instanceof FreezeStoreError&&CODES.has(error.code)?new FreezeStoreError(error.code):new FreezeStoreError('storage_unavailable');
const HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,MAX_FILE_BYTES=32768;
const IDENTITY='identity.json',INTENT='intent.json',CLAIM='close-claim.json',CLOSED='closed.json';
const STAGES=['draining','snapshotting','closing','failed'] as const;
const fileFor=(stage:FreezeStoreStage)=>'stage-'+stage+'.json';
const FILES=[IDENTITY,INTENT,CLAIM,CLOSED,...STAGES.map(fileFor)];
function record(value:unknown):asserts value is Record<string,unknown>{check(value&&typeof value==='object'&&!Array.isArray(value));check(Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);const properties=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(properties).every(key=>typeof key==='string'&&properties[key].enumerable&&Object.hasOwn(properties[key],'value')));}
function keys(value:unknown,required:readonly string[],optional:readonly string[]=[]):asserts value is Record<string,unknown>{record(value);check(required.every(key=>Object.hasOwn(value,key))&&Reflect.ownKeys(value).every(key=>typeof key==='string'&&[...required,...optional].includes(key)));}
const isId=(value:unknown):value is string=>typeof value==='string'&&UUID.test(value);
const isHash=(value:unknown):value is string=>typeof value==='string'&&HASH.test(value);
const isTime=(value:unknown):value is string=>{try{return typeof value==='string'&&value.length===24&&new Date(value).toISOString()===value;}catch{return false;}};
function identity(value:unknown):asserts value is FreezeSourceIdentity {keys(value,['sourceId','bootId','instanceId']);check(isHash(value.sourceId)&&isId(value.bootId)&&isId(value.instanceId));}
function snapshot(value:unknown):asserts value is FreezeSnapshotBinding {keys(value,['artifactId','cipherSha256','plaintextSha256','databaseSha256','schemaSha256']);check(isId(value.artifactId)&&['cipherSha256','plaintextSha256','databaseSha256','schemaSha256'].every(key=>isHash(value[key])));}
function counts(value:unknown):asserts value is FreezeZeroCounts {keys(value,['operations','database','worker','media']);check(Object.values(value).every(value=>value===0));}
function drain(value:unknown):asserts value is FreezeDrainEvidence {keys(value,['drainedAt','counts']);check(isTime(value.drainedAt));counts(value.counts);}
function canonical(value:unknown):string {if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as Record<string,unknown>)[key])).join(',')+'}';const encoded=JSON.stringify(value);check(encoded!==undefined);return encoded;}
function freeze<T>(value:T):T {if(value&&typeof value==='object'){Object.freeze(value);for(const child of Object.values(value))freeze(child);}return value;}
function derive(master:string){check(typeof master==='string'&&master.length>=32&&master.length<=30000);const seed=createHash('sha256').update(master).digest();try{return createHmac('sha256',seed).update('reader-workbench:source-freeze:store-key:v1').digest();}finally{seed.fill(0);}}
const mac=(key:Uint8Array,domain:string,value:unknown)=>createHmac('sha256',key).update('reader-workbench:source-freeze:'+domain+':v1\0').update(canonical(value)).digest('hex');
function signed<T extends object>(key:Uint8Array,domain:string,value:T):T&{mac:string}{return {...value,mac:mac(key,domain,value)};}
function authentic(value:Record<string,unknown>,key:Uint8Array,domain:string){if(!isHash(value.mac))return false;const {mac:received,...payload}=value;return timingSafeEqual(Buffer.from(received,'hex'),Buffer.from(mac(key,domain,payload),'hex'));}
function receiptShape(value:unknown):asserts value is FreezeFinalReceipt {
  keys(value,['format','sourceId','bootId','instanceId','jobId','startedAt','drainedAt','closedAt','snapshot','counts','mac']);check(value.format==='reader-final-freeze-receipt/1'&&isHash(value.sourceId)&&isId(value.bootId)&&isId(value.instanceId)&&isId(value.jobId)&&isTime(value.startedAt)&&isTime(value.drainedAt)&&isTime(value.closedAt)&&value.startedAt<=value.drainedAt&&value.drainedAt<=value.closedAt&&isHash(value.mac));snapshot(value.snapshot);counts(value.counts);
}
/** Verifies a signed receipt, not whether a copied object can close a database. */
export function verifyFinalFreezeReceipt(receipt:unknown,options:{masterKey:string;sourceId:string;expectedSnapshot?:FreezeSnapshotBinding}):boolean {
  let key:Buffer|undefined;
  try{keys(options,['masterKey','sourceId'],['expectedSnapshot']);check(isHash(options.sourceId));receiptShape(receipt);if(options.expectedSnapshot!==undefined){snapshot(options.expectedSnapshot);check(canonical(receipt.snapshot)===canonical(options.expectedSnapshot));}key=derive(options.masterKey);return receipt.sourceId===options.sourceId&&authentic(receipt,key,'final-receipt');}catch{return false;}finally{key?.fill(0);}
}
type StageRecord=FreezeSourceIdentity&{format:'reader-freeze-stage/1';jobId:string;startedAt:string;intentMac:string;stage:FreezeStoreStage|'close-claim';at:string;mac:string};
const stamp=(stat:FileStat)=>[stat.dev,stat.ino,stat.mode,stat.nlink,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(':');
const inode=(stat:FileStat)=>[stat.dev,stat.ino].map(String).join(':');
const samePath=(a:string,b:string)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
function privateOwned(stat:FileStat,directory=false){check(!stat.isSymbolicLink()&&(directory?stat.isDirectory():stat.isFile()&&stat.nlink===1n),'integrity_failed');if(process.platform!=='win32')check((stat.mode&0o077n)===0n&&(typeof process.getuid!=='function'||stat.uid===BigInt(process.getuid())),'storage_unavailable');}

/** Trusted, server-only store: no environment/IO at import time; no reset, overwrite or adopt.
 * Paths are fixed beneath privateRoot. A valid intent (including an unfinished close) stays
 * sealed across boots. Windows exposes its directory-fsync limitation through durability. */
export function createFreezeStore(options:CreateFreezeStoreOptions):FreezeStore {
  keys(options,['privateRoot','masterKey','source'],['io','now']);identity(options.source);check(typeof options.privateRoot==='string'&&isAbsolute(options.privateRoot)&&!options.privateRoot.includes('\0')&&resolve(options.privateRoot)!==parse(resolve(options.privateRoot)).root);check(options.now===undefined||typeof options.now==='function');
  if(options.io!==undefined){record(options.io);check(Object.keys(options.io).every(key=>Object.hasOwn(freezeStoreNodeIO,key)&&typeof options.io![key as keyof FreezeStoreIO]==='function'));}
  let root=resolve(options.privateRoot);const source=freeze({...options.source}),key=derive(options.masterKey),io:FreezeStoreIO={...freezeStoreNodeIO,...options.io},now=options.now||(()=>new Date().toISOString());
  let queue:Promise<unknown>=Promise.resolve();const finishing=new Map<string,{binding:string;promise:Promise<FreezeFinalReceipt>}>();
  const serial=<T>(operation:()=>Promise<T>):Promise<T>=>{const pending=queue.then(operation).catch(error=>{throw safe(error);});queue=pending.catch(()=>{});return pending;};
  const currentTime=()=>{const at=now();check(isTime(at));return at;};
  async function maybe(path:string){try{return await io.lstat(path);}catch(error){if((error as NodeJS.ErrnoException)?.code==='ENOENT')return null;throw error;}}
  async function rootFor(create:boolean):Promise<FileStat|null>{
    const prefix=parse(root).root,parts=root.slice(prefix.length).split(/[\\/]/).filter(Boolean);let path=prefix;
    for(let index=0;index<parts.length;index++){path=join(path,parts[index]);let found=await maybe(path);if(!found){if(index!==parts.length-1)fail('storage_unavailable');if(!create)return null;try{await io.mkdir(path,0o700);}catch(error){if((error as NodeJS.ErrnoException)?.code!=='EEXIST')throw error;}found=await io.lstat(path);}check(found.isDirectory()&&!found.isSymbolicLink(),'storage_unavailable');}
    // After rejecting symlinks in every existing component, resolve benign Windows 8.3
    // aliases once; all later file access and root-identity checks use this canonical path.
    root=await io.realpath(root);const found=await io.lstat(root);privateOwned(found,true);return found;
  }
  async function stableRoot(expected:FileStat){const actual=await io.lstat(root);privateOwned(actual,true);check(inode(actual)===inode(expected)&&samePath(await io.realpath(root),root),'integrity_failed');}
  async function readSmall(name:string,rootStat:FileStat){check(FILES.includes(name),'invalid_options');await stableRoot(rootStat);const path=join(root,name),before=await io.lstat(path);privateOwned(before);check(before.size>0n&&before.size<=BigInt(MAX_FILE_BYTES)&&samePath(await io.realpath(path),path),'integrity_failed');const handle=await io.open(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW),0o600);
    try{check(stamp(await handle.stat())===stamp(before),'integrity_failed');const bytes=Buffer.alloc(Number(before.size));let offset=0;while(offset<bytes.length){const result=await handle.read(bytes,offset,bytes.length-offset,offset);check(Number.isSafeInteger(result.bytesRead)&&result.bytesRead>0&&result.bytesRead<=bytes.length-offset,'integrity_failed');offset+=result.bytesRead;}check(stamp(await handle.stat())===stamp(before)&&stamp(await io.lstat(path))===stamp(before),'integrity_failed');await stableRoot(rootStat);const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));record(value);return value;}finally{await handle.close();}
  }
  async function writeExclusive(name:string,value:unknown,rootStat:FileStat,signal?:AbortSignal){
    check(FILES.includes(name),'invalid_options');const bytes=Buffer.from(JSON.stringify(value)+'\n');check(bytes.length<=MAX_FILE_BYTES,'invalid_options');const pending='.pending-'+randomUUID(),pendingPath=join(root,pending),destination=join(root,name);let created=false,published=false,handle:FreezeStoreHandle|undefined;
    try{
      if(signal?.aborted)fail('cancelled');await stableRoot(rootStat);handle=await io.open(pendingPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(process.platform==='win32'?0:constants.O_NOFOLLOW),0o600);created=true;privateOwned(await handle.stat());let offset=0;while(offset<bytes.length){const result=await handle.write(bytes,offset,bytes.length-offset,offset);check(Number.isSafeInteger(result.bytesWritten)&&result.bytesWritten>0&&result.bytesWritten<=bytes.length-offset,'storage_unavailable');offset+=result.bytesWritten;}
      await handle.sync();await handle.close();handle=undefined;await stableRoot(rootStat);if(signal?.aborted)fail('cancelled');await io.link(pendingPath,destination);published=true;await io.unlink(pendingPath);created=false;await io.syncDirectory(root);await stableRoot(rootStat);check(canonical(await readSmall(name,rootStat))===canonical(value),'integrity_failed');
    }finally{
      if(handle)await handle.close().catch(()=>{});
      // Keep an interrupted unpublished file as durable fail-closed evidence. Never clean a
      // failed first intent back to an apparently fresh/open store. Published records stay.
      if(created&&published){try{await stableRoot(rootStat);await io.unlink(pendingPath);await io.syncDirectory(root);}catch{/* A leftover pending file deliberately makes future reads sealed. */}}
    }
  }
  async function state():Promise<FreezeStoreState>{
    try{
      const rootStat=await rootFor(false);if(!rootStat)return {state:'open'};const names=await io.readdir(root);if(names.length===0)return {state:'open'};if(names.length>32||names.some(name=>!FILES.includes(name)))return {state:'sealed',reason:'incomplete_state'};
      if(!names.includes(IDENTITY))return {state:'sealed',reason:'invalid_state'};
      const owner=await readSmall(IDENTITY,rootStat);keys(owner,['format','sourceId','mac']);check(owner.format==='reader-freeze-store-identity/1'&&isHash(owner.sourceId)&&authentic(owner,key,'identity'),'integrity_failed');if(owner.sourceId!==source.sourceId)return {state:'sealed',reason:'source_mismatch'};
      if(!names.includes(INTENT))return {state:'sealed',reason:'incomplete_state'};
      const value=await readSmall(INTENT,rootStat);keys(value,['format','sourceId','bootId','instanceId','jobId','startedAt','mac']);check(value.format==='reader-freeze-intent/1'&&value.sourceId===source.sourceId&&isId(value.bootId)&&isId(value.instanceId)&&isId(value.jobId)&&isTime(value.startedAt)&&authentic(value,key,'intent'),'integrity_failed');const intent=value as FreezeIntent;
      let at=intent.startedAt,stage:'intent'|FreezeStoreStage='intent';
      const matches=(value:Record<string,unknown>,expected:FreezeStoreStage|'close-claim')=>{
        keys(value,['format','sourceId','bootId','instanceId','jobId','startedAt','intentMac','stage','at','mac']);check(value.format==='reader-freeze-stage/1'&&value.sourceId===intent.sourceId&&value.bootId===intent.bootId&&value.instanceId===intent.instanceId&&value.jobId===intent.jobId&&value.startedAt===intent.startedAt&&value.intentMac===intent.mac&&value.stage===expected&&isTime(value.at)&&value.at>=at&&authentic(value,key,expected==='close-claim'?'close-claim':'stage'),'integrity_failed');
      };
      for(const next of STAGES){if(!names.includes(fileFor(next)))continue;check(next==='failed'||stage==='intent'&&next==='draining'||stage==='draining'&&next==='snapshotting'||stage==='snapshotting'&&next==='closing','invalid_stage');const entry=await readSmall(fileFor(next),rootStat);matches(entry,next);at=entry.at as string;stage=next;}
      if(names.includes(CLAIM)){check(stage==='closing'||stage==='failed','invalid_stage');const claim=await readSmall(CLAIM,rootStat);const latest=at;at=(await readSmall(fileFor('closing'),rootStat)).at as string;matches(claim,'close-claim');check((claim.at as string)<=latest||stage==='closing','integrity_failed');at=stage==='closing'?claim.at as string:latest;}
      if(names.includes(CLOSED)){
        check(stage==='closing'&&names.includes(CLAIM),'invalid_stage');const receipt=await readSmall(CLOSED,rootStat);receiptShape(receipt);check(receipt.sourceId===intent.sourceId&&receipt.bootId===intent.bootId&&receipt.instanceId===intent.instanceId&&receipt.jobId===intent.jobId&&receipt.startedAt===intent.startedAt&&receipt.closedAt>=at&&authentic(receipt,key,'final-receipt'),'integrity_failed');return freeze({state:'sealed',reason:'closed',stage:'closed',intent,receipt});
      }
      return freeze({state:'sealed',reason:'in_progress',stage,intent});
    }catch(error){return {state:'sealed',reason:error instanceof FreezeStoreError&&['integrity_failed','invalid_options','invalid_stage'].includes(error.code)?'invalid_state':'storage_unavailable'};}
  }
  async function requireJob(jobId:string){const read=await state();check(read.state==='sealed'&&read.intent&&read.reason==='in_progress','store_sealed');const intent=read.intent;check(intent.jobId===jobId&&intent.bootId===source.bootId&&intent.instanceId===source.instanceId,'job_mismatch');return {read,intent,rootStat:(await rootFor(false))!};}
  async function beginIntent(raw:{jobId:string;startedAt:string}){keys(raw,['jobId','startedAt']);check(isId(raw.jobId)&&isTime(raw.startedAt));const input={jobId:raw.jobId,startedAt:raw.startedAt};return serial(async()=>{
    keys(input,['jobId','startedAt']);check(isId(input.jobId)&&isTime(input.startedAt));const prior=await state();if(prior.state==='sealed'){
      if(prior.reason==='in_progress'&&prior.stage==='intent'&&prior.intent?.jobId===input.jobId&&prior.intent.startedAt===input.startedAt&&prior.intent.bootId===source.bootId&&prior.intent.instanceId===source.instanceId)return prior.intent;
      fail('store_sealed');
    }
    const rootStat=(await rootFor(true))!;check((await io.readdir(root)).length===0,'store_sealed');const owner=signed(key,'identity',{format:'reader-freeze-store-identity/1',sourceId:source.sourceId});await writeExclusive(IDENTITY,owner,rootStat);
    // Only this invocation may bridge its freshly published identity to the first intent.
    // A later reader must treat an identity-only crash state as sealed, never as fresh/open.
    const fresh=await io.readdir(root);check(fresh.length===1&&fresh[0]===IDENTITY&&canonical(await readSmall(IDENTITY,rootStat))===canonical(owner),'store_sealed');const intent:FreezeIntent=signed(key,'intent',{format:'reader-freeze-intent/1' as const,...source,jobId:input.jobId,startedAt:input.startedAt});await writeExclusive(INTENT,intent,rootStat);return freeze(intent);
  });}
  async function persistStage(raw:{jobId:string;stage:FreezeStoreStage;at:string}){keys(raw,['jobId','stage','at']);check(isId(raw.jobId)&&STAGES.includes(raw.stage)&&isTime(raw.at));const input={jobId:raw.jobId,stage:raw.stage,at:raw.at};return serial(async()=>{
    keys(input,['jobId','stage','at']);check(isId(input.jobId)&&STAGES.includes(input.stage)&&isTime(input.at));const {read,intent,rootStat}=await requireJob(input.jobId);check(input.at>=intent.startedAt,'invalid_stage');
    const name=fileFor(input.stage),prior=await maybe(join(root,name));const value:StageRecord=signed(key,'stage',{format:'reader-freeze-stage/1' as const,...source,jobId:intent.jobId,startedAt:intent.startedAt,intentMac:intent.mac,stage:input.stage,at:input.at});
    if(prior){check(canonical(await readSmall(name,rootStat))===canonical(value),'invalid_stage');return;}
    const allowed=input.stage==='failed'||read.stage==='intent'&&input.stage==='draining'||read.stage==='draining'&&input.stage==='snapshotting'||read.stage==='snapshotting'&&input.stage==='closing';check(allowed&&read.stage!=='failed','invalid_stage');
    if(read.stage!=='intent'){const previous=await readSmall(fileFor(read.stage as FreezeStoreStage),rootStat);check(input.at>=(previous.at as string),'invalid_stage');}await writeExclusive(name,value,rootStat);
  });}
  function finish(input:FinishFreezeInput):Promise<FreezeFinalReceipt>{
    try{
      keys(input,['jobId','snapshot','drained','close'],['signal','closeTimeoutMs']);check(isId(input.jobId)&&typeof input.close==='function');snapshot(input.snapshot);drain(input.drained);check(input.closeTimeoutMs===undefined||Number.isSafeInteger(input.closeTimeoutMs)&&input.closeTimeoutMs>=1&&input.closeTimeoutMs<=3_600_000);check(input.signal===undefined||typeof input.signal.addEventListener==='function'&&typeof input.signal.removeEventListener==='function'&&typeof input.signal.aborted==='boolean');
      const binding=mac(key,'finish-input',{jobId:input.jobId,snapshot:input.snapshot,drained:input.drained}),existing=finishing.get(input.jobId);if(existing){check(existing.binding===binding,'job_mismatch');return existing.promise;}
      // Copy all signed fields before any await, so a caller cannot alter the binding in flight.
      const value={jobId:input.jobId,snapshot:{...input.snapshot},drained:{drainedAt:input.drained.drainedAt,counts:{...input.drained.counts}},close:input.close,signal:input.signal,timeout:input.closeTimeoutMs};
      const operation=(async()=>{
        const begun=await serial(async()=>{
          if(value.signal?.aborted)fail('cancelled');const read=await state();if(read.state==='sealed'&&read.reason==='closed'&&read.receipt){check(read.receipt.jobId===value.jobId&&read.receipt.bootId===source.bootId&&read.receipt.instanceId===source.instanceId&&canonical(read.receipt.snapshot)===canonical(value.snapshot)&&read.receipt.drainedAt===value.drained.drainedAt&&canonical(read.receipt.counts)===canonical(value.drained.counts),'store_sealed');return {receipt:read.receipt};}
          const {read:current,intent,rootStat}=await requireJob(value.jobId);check(current.stage==='closing'&&value.drained.drainedAt>=intent.startedAt,'invalid_stage');check(!await maybe(join(root,CLAIM)),'store_sealed');const at=currentTime(),closing=await readSmall(fileFor('closing'),rootStat);check(at>=(closing.at as string),'invalid_stage');await writeExclusive(CLAIM,signed(key,'close-claim',{format:'reader-freeze-stage/1',...source,jobId:intent.jobId,startedAt:intent.startedAt,intentMac:intent.mac,stage:'close-claim',at}),rootStat,value.signal);return {intent};
        });if(begun.receipt)return begun.receipt;
        let timer:ReturnType<typeof setTimeout>|undefined,abort:(()=>void)|undefined;
        try{
          if(value.signal?.aborted)fail('cancelled');const closing=Promise.resolve().then(()=>value.close()).then(result=>{check(result===undefined,'close_failed');}).catch(()=>{fail('close_failed');});const stopped=new Promise<never>((_,reject)=>{
            abort=()=>reject(new FreezeStoreError('cancelled'));value.signal?.addEventListener('abort',abort,{once:true});if(value.signal?.aborted)abort();if(value.timeout!==undefined)timer=setTimeout(()=>reject(new FreezeStoreError('close_timeout')),value.timeout);
          });await Promise.race([closing,stopped]);if(value.signal?.aborted)fail('cancelled');
        }finally{if(timer)clearTimeout(timer);if(abort)value.signal?.removeEventListener('abort',abort);}
        return await serial(async()=>{
          if(value.signal?.aborted)fail('cancelled');const {read,intent,rootStat}=await requireJob(value.jobId);check(read.stage==='closing','store_sealed');const closedAt=currentTime(),claim=await readSmall(CLAIM,rootStat);check(closedAt>=value.drained.drainedAt&&closedAt>=(claim.at as string),'invalid_stage');
          const receipt:FreezeFinalReceipt=signed(key,'final-receipt',{format:'reader-final-freeze-receipt/1' as const,...source,jobId:intent.jobId,startedAt:intent.startedAt,drainedAt:value.drained.drainedAt,closedAt,snapshot:value.snapshot,counts:value.drained.counts});if(value.signal?.aborted)fail('cancelled');await writeExclusive(CLOSED,receipt,rootStat,value.signal);return freeze(receipt);
        });
      })().catch(error=>{throw safe(error);});finishing.set(input.jobId,{binding,promise:operation});return operation;
    }catch(error){return Promise.reject(safe(error));}
  }
  return {durability:process.platform==='win32'?'file-fsync-windows-directory-sync-unavailable':'file-and-directory-fsync',read:state,beginIntent,persistStage,finish};
}
