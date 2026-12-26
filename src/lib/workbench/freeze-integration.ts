import {lstat,realpath} from 'node:fs/promises';
import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import {dirname,isAbsolute,join,parse,resolve} from 'node:path';
import {createFreezeRuntime,type FreezeRuntime,type FreezeLeaseKind,type FreezeRuntimeStatus} from './freeze-runtime';
import {createFreezeStore,type FreezeSourceIdentity} from './freeze-store';

type Code='local_freeze_configuration'|'local_source_fenced'|'local_tracking_not_adopted'|'local_tracking_not_fresh'|'local_freeze_key_required'|'local_freeze_key_changed'|'local_source_changed'|'local_close_not_allowed'|'local_instance_missing'|'local_transaction_closed';
const CODES=new Set<Code>(['local_freeze_configuration','local_source_fenced','local_tracking_not_adopted','local_tracking_not_fresh','local_freeze_key_required','local_freeze_key_changed','local_source_changed','local_close_not_allowed','local_instance_missing','local_transaction_closed']);
export class LocalFreezeIntegrationError extends Error {
  readonly status=503;
  constructor(readonly code:Code){super('The local workbench source is temporarily unavailable.');this.name='LocalFreezeIntegrationError';}
  toJSON(){return {code:this.code,status:this.status};}
}
function fail(code:Code):never{throw new LocalFreezeIntegrationError(code);}
export function isLocalFreezeUnavailable(error:unknown):boolean {
  if(!error||typeof error!=='object')return false;const value=error as {name?:unknown;status?:unknown;code?:unknown};
  // A stable narrow shape also recognises errors from a retained pre-HMR module instance.
  return value.status===503&&(value.name==='FreezeRuntimeError'&&typeof value.code==='string'||value.name==='LocalFreezeIntegrationError'&&CODES.has(value.code as Code));
}
type Binding={path:string;sourceId:string;storeRoot:string};
type IntegrationState={binding?:Binding;runtime?:FreezeRuntime;identity?:FreezeSourceIdentity;initializing?:Promise<void>;passiveBoot:boolean;untrackedActivity:boolean;workerReady:boolean;rawPath?:string;masterFingerprint?:Buffer};
const KEY=Symbol.for('reader-workbench.local-freeze-integration.v1');
type Host=typeof globalThis&{readerEmbedded?:Promise<unknown>;readerWorkbenchWorker?:{timer?:unknown;inFlight?:unknown;startedAt?:unknown};[KEY]?:IntegrationState};
const host=globalThis as Host;
const state=()=>host[KEY]||(host[KEY]={passiveBoot:false,untrackedActivity:false,workerReady:false});
const localConfigured=()=>typeof process.env.LOCAL_PGLITE_PATH==='string'&&!!process.env.LOCAL_PGLITE_PATH.trim();
const tracked=()=>process.env.WB_LOCAL_FREEZE_TRACKING==='1';
const masterFingerprint=(value:string)=>createHash('sha256').update('reader-workbench:local-freeze-master-binding:v1\0').update(value).digest();
const missing=(error:unknown)=>(error as NodeJS.ErrnoException)?.code==='ENOENT';
async function exists(path:string){try{await lstat(path);return true;}catch(error){if(missing(error))return false;throw error;}}
/** All selectors are trusted deployment configuration. No HTTP path/options enter here. */
async function physicalBinding():Promise<Binding>{
  try{
    const configured=process.env.LOCAL_PGLITE_PATH;if(typeof configured!=='string'||!configured.trim()||configured.includes('\0')||configured.length>32768)fail('local_freeze_configuration');
    const absolute=resolve(configured),prefix=parse(absolute).root,parts=absolute.slice(prefix.length).split(/[\\/]/).filter(Boolean);if(!parts.length)fail('local_freeze_configuration');let current=prefix;
    for(let index=0;index<parts.length;index++){
      current=join(current,parts[index]);try{const value=await lstat(current);if(!value.isDirectory()||value.isSymbolicLink())fail('local_freeze_configuration');}
      catch(error){if(!missing(error)||index!==parts.length-1)throw error;current=join(await realpath(dirname(current)),parts[index]);}
    }
    let canonical:string;try{canonical=await realpath(current);}catch(error){if(!missing(error))throw error;canonical=join(await realpath(dirname(current)),parts.at(-1)!);}
    if(!isAbsolute(canonical))fail('local_freeze_configuration');const normal=process.platform==='win32'?canonical.toLowerCase():canonical;
    const sourceId=createHash('sha256').update('reader-workbench:local-pglite-source:v1\0'+normal).digest('hex');
    return {path:canonical,sourceId,storeRoot:join(dirname(canonical),'.reader-local-freeze-'+sourceId)};
  }catch(error){if(isLocalFreezeUnavailable(error))throw error;fail('local_freeze_configuration');}
}
async function binding():Promise<Binding>{
  const found=await physicalBinding(),current=host[KEY];
  if(current?.runtime&&current.binding?.sourceId!==found.sourceId)fail('local_source_changed');
  return found;
}
async function fencePresent(found:Binding){try{return await exists(found.storeRoot);}catch{fail('local_source_fenced');}}
function retainedLocal(){if(!localConfigured()&&(host[KEY]?.runtime||host.readerEmbedded))fail('local_source_changed');}
function safeStatus(runtime:FreezeRuntimeStatus){return {phase:runtime.phase,source:{...runtime.source},counts:{...runtime.counts},adopted:runtime.adopted,jobId:runtime.jobId,closeInvoked:runtime.closeInvoked,closeFulfilled:runtime.closeFulfilled,hasReceipt:runtime.hasReceipt};}
export type LocalFreezeSafeStatus={local:boolean;tracking:boolean;blocked:boolean;phase:string;runtime?:ReturnType<typeof safeStatus>};
/** Safe serialisable view only: no physical path, master/store capability or raw operation data. */
export async function getLocalFreezeStatus():Promise<LocalFreezeSafeStatus>{
  try{retainedLocal();if(!localConfigured())return {local:false,tracking:false,blocked:false,phase:'not-local'};const found=await binding(),current=host[KEY];
    if(current?.runtime){const value=current.runtime.status(),sealed=await fencePresent(found);return {local:true,tracking:true,blocked:value.phase!=='open'||sealed,phase:value.phase==='open'&&sealed?'persisted-fence':value.phase,runtime:safeStatus(value)};}
    const sealed=await fencePresent(found);return {local:true,tracking:tracked(),blocked:sealed||tracked(),phase:sealed?'persisted-fence':tracked()?'unadopted':'tracking-disabled'};
  }catch{return {local:true,tracking:tracked(),blocked:true,phase:'unavailable'};}
}
/** Called/awaited only by fresh instrumentation, before DB use or worker startup.
 * Passive boots cannot later upgrade themselves via HMR or an environment flag change. */
export function adoptLocalFreezeTracking():Promise<void>{
  try{
    retainedLocal();if(!localConfigured())return Promise.resolve();const current=state();if(current.initializing){if(current.passiveBoot&&tracked())return Promise.reject(new LocalFreezeIntegrationError('local_tracking_not_fresh'));return current.initializing;}
    if(current.runtime?.status().adopted)return Promise.resolve();
    current.initializing=(async()=>{
      const found=await binding();if(await fencePresent(found))fail('local_source_fenced');
      if(!tracked()){current.passiveBoot=true;current.binding=found;current.rawPath=process.env.LOCAL_PGLITE_PATH;current.workerReady=true;return;}
      const oldWorker=host.readerWorkbenchWorker;
      if(current.passiveBoot||current.untrackedActivity||host.readerEmbedded||oldWorker?.timer||oldWorker?.inFlight||oldWorker?.startedAt)fail('local_tracking_not_fresh');
      const master=process.env.WB_MASTER_KEY;if(typeof master!=='string'||master.length<32||master.length>30000)fail('local_freeze_key_required');
      const identity:FreezeSourceIdentity={sourceId:found.sourceId,bootId:randomUUID(),instanceId:randomUUID()},store=createFreezeStore({privateRoot:found.storeRoot,masterKey:master,source:identity});
      current.binding=found;current.identity=identity;current.rawPath=process.env.LOCAL_PGLITE_PATH;current.masterFingerprint=masterFingerprint(master);current.runtime=createFreezeRuntime({source:identity,store});
      await current.runtime.adopt(current.runtime.createAdoptionPermit({trackingEnabled:true,instrumentationBeforeWorker:true,legacyDatabasePresent:false,legacyWorkerPresent:false}));current.workerReady=true;
    })();return current.initializing;
  }catch(error){return Promise.reject(isLocalFreezeUnavailable(error)?error:new LocalFreezeIntegrationError('local_freeze_configuration'));}
}
/** Complete-operation admission. PG mode is an immediate pass-through without FS/master access. */
export async function runLocalFreezeOperation<T>(kind:FreezeLeaseKind,operation:()=>T|Promise<T>):Promise<T>{
  retainedLocal();if(!localConfigured())return operation();const found=await binding(),current=state();
  if(current.runtime){
    return current.runtime.run(kind,async()=>{
      // Existing operations remain allowed after our own freeze seals. In OPEN, an
      // externally present fence still blocks before any auth, filesystem or DB work.
      if(current.runtime!.status().phase==='open'&&await fencePresent(found)&&current.runtime!.status().phase==='open')fail('local_source_fenced');return operation();
    });
  }
  if(await fencePresent(found))fail('local_source_fenced');
  current.untrackedActivity=true;if(tracked())fail('local_tracking_not_adopted');return operation();
}
/** Server-internal constructor input. The DB module always opens this canonical path. */
export async function getCheckedLocalPGlitePath():Promise<string>{
  retainedLocal();if(!localConfigured())fail('local_freeze_configuration');const found=await binding(),current=host[KEY];
  if(!current?.runtime&&await fencePresent(found))fail('local_source_fenced');return found.path;
}
/** G3 may use this capability internally. Never return it, its store, or a master via HTTP. */
export async function getAdoptedLocalFreezeRuntime():Promise<FreezeRuntime>{
  retainedLocal();if(!localConfigured())fail('local_tracking_not_adopted');await binding();const runtime=host[KEY]?.runtime;if(!runtime?.status().adopted)fail('local_tracking_not_adopted');return runtime;
}
/** Server-internal only. Pin this value for one control job; never serialize it.
 * Environment hot reload cannot silently replace the master adopted by the store. */
export function getBoundLocalFreezeMasterKey():string{
  retainedLocal();const current=host[KEY];if(!localConfigured()||!current?.runtime?.status().adopted||!current.masterFingerprint)fail('local_tracking_not_adopted');
  const value=process.env.WB_MASTER_KEY;if(typeof value!=='string'||value.length<32||value.length>30000)fail('local_freeze_key_required');
  const fingerprint=masterFingerprint(value);try{if(!timingSafeEqual(fingerprint,current.masterFingerprint))fail('local_freeze_key_changed');return value;}finally{fingerprint.fill(0);}
}
/** Synchronous startup guard; instrumentation has already performed the filesystem check. */
export function isLocalFreezeWorkerStartAllowed():boolean {
  if(!localConfigured())return !host[KEY]?.runtime&&!host.readerEmbedded;
  const current=host[KEY];if(current?.runtime)return current.runtime.status().phase==='open'&&current.runtime.status().adopted;
  return !tracked()&&!!current?.workerReady&&current.rawPath===process.env.LOCAL_PGLITE_PATH;
}
