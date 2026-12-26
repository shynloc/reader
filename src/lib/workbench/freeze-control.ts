import {requireActor,requireOwner} from './auth';
import {WorkbenchError} from './errors';
import {getAdoptedLocalFreezeRuntime,getBoundLocalFreezeMasterKey,getLocalFreezeStatus,isLocalFreezeUnavailable,type LocalFreezeSafeStatus} from './freeze-integration';
import {closeExistingLocalFreezeDatabase} from '../db';
import {stopWorkbenchWorker} from './worker';
import {createSourceSnapshotArtifact,openSourceSnapshotArtifact,type SourceSnapshotArtifactSummary} from './source-snapshot-control';
import {createFinalSourcePackage,finalSourcePackageLength} from './final-source-package';
import type {FreezeRuntime} from './freeze-runtime';
import type {FreezeSourceIdentity} from './freeze-store';
import type {Actor} from './types';

const TIMEOUT_MS=120_000,MAX_BODY=2048;
const HASH=/^[a-f0-9]{64}$/,UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const FIELDS=['action','sourceId','bootId','instanceId'] as const;
const HEADERS={'Cache-Control':'private, no-store','Pragma':'no-cache','Vary':'Cookie, Authorization','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin'};
const MESSAGE='迁移交接未能完成，请检查维护状态后重试。';
export type LocalSourceHandoffStatus={local:boolean;canFreeze:boolean;phase:string;source?:FreezeSourceIdentity};
/** Server-only injected capabilities. Never populate these from HTTP selectors. */
export type LocalFreezeControlDependencies={
  actor:(request:Request)=>Promise<Actor>;status:()=>Promise<LocalFreezeSafeStatus>;runtime:()=>Promise<FreezeRuntime>;masterKey:()=>string|undefined;
  stopWorker:()=>Promise<void>;closeDatabase:()=>Promise<void>;
  createSnapshot:(actor:Actor,options:{signal:AbortSignal;masterKey:string})=>Promise<SourceSnapshotArtifactSummary>;
  openSnapshot:(actor:Actor,id:string,options:{signal:AbortSignal;masterKey:string})=>Promise<{summary:SourceSnapshotArtifactSummary;body:ReadableStream<Uint8Array>}>;
};
function fail(status=400,code='invalid_freeze_request'):never{throw new WorkbenchError(status,MESSAGE,code);}
function credential(request:Request){
  const auth=request.headers.get('authorization')||'',cookie=(request.headers.get('cookie')||'').split(';').find(value=>value.trim().startsWith('reader_wb_session='));
  if(!(auth.startsWith('Bearer ')&&auth.slice(7).trim())&&!cookie?.trim().slice('reader_wb_session='.length).trim())fail(401,'unauthorized');
}
function noQuery(request:Request){if(new URL(request.url).search)fail();}
function origin(request:Request){
  const requestUrl=new URL(request.url);if(!['http:','https:'].includes(requestUrl.protocol))fail(403,'invalid_origin');
  // Next dev may normalize Request.url to localhost while preserving the actual
  // incoming Host. Never substitute forwarded headers or a different APP_URL.
  let expected=requestUrl.origin;const host=request.headers.get('host');
  if(host!==null){
    if(!host||host.length>512||/[\/\\?#@,\s\u0000-\u001f\u007f]/.test(host)||host.endsWith(':'))fail(403,'invalid_origin');
    try{const parsed=new URL(requestUrl.protocol+'//'+host);if(!parsed.hostname||parsed.username||parsed.password||parsed.pathname!=='/'||parsed.search||parsed.hash)fail(403,'invalid_origin');expected=parsed.origin;}catch{fail(403,'invalid_origin');}
  }
  if(request.headers.get('origin')!==expected)fail(403,'invalid_origin');
}
async function textBody(request:Request){
  const declared=request.headers.get('content-length');if(declared!==null&&(!/^\d+$/.test(declared)||BigInt(declared)>BigInt(MAX_BODY)))fail(413,'freeze_body_too_large');
  const reader=request.body?.getReader(),parts:Uint8Array[]=[];let bytes=0;
  try{if(reader)for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>MAX_BODY){await reader.cancel();fail(413,'freeze_body_too_large');}parts.push(part.value);}if(request.signal.aborted)fail(409,'freeze_cancelled');return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts));}
  catch(error){if(error instanceof WorkbenchError)throw error;fail();}finally{reader?.releaseLock();}
}
/** The tiny object grammar rejects duplicate JSON keys before parsing values. */
function jsonPairs(raw:string):[string,string][]{
  let index=0;const space=()=>{while(/[ \t\r\n]/.test(raw[index]||'')&&index<raw.length)index++;};
  function token(){space();const match=/^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"/.exec(raw.slice(index));if(!match)fail();index+=match[0].length;return JSON.parse(match[0]) as string;}
  space();if(raw[index++]!=='{')fail();space();const pairs:[string,string][]=[];
  if(raw[index]!=='}')for(;;){const key=token();space();if(raw[index++]!==':')fail();const value=token();pairs.push([key,value]);space();if(raw[index]!==',')break;index++;}
  if(raw[index++]!=='}')fail();space();if(index!==raw.length)fail();return pairs;
}
async function submission(request:Request):Promise<FreezeSourceIdentity>{
  noQuery(request);origin(request);const encoding=request.headers.get('content-encoding');if(encoding&&encoding!=='identity')fail();
  const contentType=request.headers.get('content-type')||'',type=contentType.split(';')[0].trim().toLowerCase();
  if(!['application/json','application/x-www-form-urlencoded'].includes(type)||contentType.split(';').slice(1).some(value=>!/^\s*charset\s*=\s*(?:utf-8|"utf-8")\s*$/i.test(value)))fail();
  const raw=await textBody(request);let pairs:[string,string][];
  if(type==='application/json')pairs=jsonPairs(raw);else{if(/%(?![\da-fA-F]{2})/.test(raw))fail();pairs=[...new URLSearchParams(raw)];}
  if(pairs.length!==FIELDS.length||new Set(pairs.map(([key])=>key)).size!==FIELDS.length||pairs.some(([key])=>!FIELDS.includes(key as typeof FIELDS[number])))fail();
  const body=Object.fromEntries(pairs);if(body.action!=='freeze'||!HASH.test(body.sourceId)||!UUID.test(body.bootId)||!UUID.test(body.instanceId))fail();
  return {sourceId:body.sourceId,bootId:body.bootId,instanceId:body.instanceId};
}
function fixedError(error:unknown){
  const status=error instanceof WorkbenchError?error.status:isLocalFreezeUnavailable(error)?503:500;
  const code=error instanceof WorkbenchError&&['unauthorized','owner_required','invalid_origin','invalid_freeze_request','freeze_body_too_large','freeze_cancelled','freeze_source_changed','freeze_not_available'].includes(error.code)?error.code:status===503?'workspace_frozen':'freeze_failed';
  return Response.json({error:MESSAGE,code},{status,headers:HEADERS});
}
/** Owns the inner reader even when cancellation occurs before the generator reads it.
 * cancel() awaits the original file stream's cleanup before releasing the HTTP lease. */
function packageBody(inner:ReadableStream<Uint8Array>,options:Omit<Parameters<typeof createFinalSourcePackage>[0],'source'>,signal:AbortSignal){
  const reader=inner.getReader();let ended=false,cleanup:Promise<void>|undefined,iterator:AsyncIterator<Uint8Array>,controller:ReadableStreamDefaultController<Uint8Array>,cancelled=false;
  function close(){if(!cleanup)cleanup=(async()=>{try{if(!ended)await reader.cancel();}finally{reader.releaseLock();}})();return cleanup;}
  const source:AsyncIterable<Uint8Array>={[Symbol.asyncIterator](){return {async next(){const part=await reader.read();if(part.done){ended=true;await close();}return part;},async return(){await close();return {done:true,value:undefined};}};}};
  iterator=createFinalSourcePackage({...options,source});
  const stop=async()=>{signal.removeEventListener('abort',abort);await close();await iterator.return?.();};
  const abort=()=>{cancelled=true;void stop().catch(()=>{}).finally(()=>{try{controller.error(new Error(MESSAGE));}catch{}});};
  return new ReadableStream<Uint8Array>({start(value){controller=value;signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();},async pull(value){
    if(cancelled)return;try{const part=await iterator.next();if(cancelled)return;if(part.done){await stop();value.close();}else value.enqueue(part.value);}
    catch{cancelled=true;await stop().catch(()=>{});value.error(new Error(MESSAGE));}
  },async cancel(){cancelled=true;try{await stop();}catch{throw new Error(MESSAGE);}}});
}

export function createLocalFreezeController(dependencies:LocalFreezeControlDependencies){
  return {
    async GET(request:Request){try{credential(request);const actor=await dependencies.actor(request);requireOwner(actor);noQuery(request);const status=await dependencies.status();
      const value:LocalSourceHandoffStatus={local:status.local,canFreeze:status.local&&status.tracking&&!status.blocked&&status.phase==='open'&&status.runtime?.adopted===true,phase:status.phase,...(status.runtime?.adopted?{source:{...status.runtime.source}}:{})};
      return Response.json(value,{headers:HEADERS});
    }catch(error){return fixedError(error);}},
    async POST(request:Request){let opened:ReadableStream<Uint8Array>|undefined;try{
      credential(request);const actor=await dependencies.actor(request);requireOwner(actor);const selected=await submission(request),runtime=await dependencies.runtime(),status=runtime.status();
      if(!status.adopted)fail(409,'freeze_not_available');if(Object.keys(selected).some(key=>selected[key as keyof FreezeSourceIdentity]!==status.source[key as keyof FreezeSourceIdentity]))fail(409,'freeze_source_changed');
      const masterKey=dependencies.masterKey();if(typeof masterKey!=='string'||masterKey.length<32||masterKey.length>30000)fail(503,'freeze_not_available');
      const receipt=await runtime.freeze({stopWorker:dependencies.stopWorker,closeDatabase:dependencies.closeDatabase,timeoutMs:TIMEOUT_MS,signal:request.signal,async snapshot(){
        const summary=await dependencies.createSnapshot(actor,{signal:request.signal,masterKey});return {artifactId:summary.id,cipherSha256:summary.archive.cipherHash,plaintextSha256:summary.archive.plainHash,databaseSha256:summary.database.dataHash,schemaSha256:summary.database.schemaHash};
      }});
      // Owner authentication is already complete. This capability only reads the private
      // artifact filesystem after the same held PGlite instance has closed.
      const artifact=await dependencies.openSnapshot(actor,receipt.snapshot.artifactId,{signal:request.signal,masterKey});opened=artifact.body;
      const metadata={masterKey,expectedSourceId:selected.sourceId,receipt,snapshot:artifact.summary},length=finalSourcePackageLength(metadata);
      const body=packageBody(opened,{...metadata,signal:request.signal},request.signal);opened=undefined;
      return new Response(body,{headers:{...HEADERS,'Content-Type':'application/octet-stream','Content-Length':String(length),'Content-Disposition':'attachment; filename="reader-final-handoff-'+artifact.summary.id+'.rwbfp"'}});
    }catch(error){if(opened)await opened.cancel().catch(()=>{});return fixedError(error);}},
  };
}
const controller=createLocalFreezeController({actor:requireActor,status:getLocalFreezeStatus,runtime:getAdoptedLocalFreezeRuntime,masterKey:getBoundLocalFreezeMasterKey,stopWorker:stopWorkbenchWorker,closeDatabase:closeExistingLocalFreezeDatabase,
  createSnapshot(actor,{signal,masterKey}){getBoundLocalFreezeMasterKey();return createSourceSnapshotArtifact(actor,{signal,trusted:{masterKey,allowInitializeEmptyMediaRoot:true}});},
  openSnapshot:(actor,id,{signal,masterKey})=>openSourceSnapshotArtifact(actor,id,{signal,trusted:{masterKey}}),
});
export const getLocalSourceHandoff=controller.GET;
export const freezeLocalSourceHandoff=controller.POST;
