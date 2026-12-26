/** Operator-run migration of the authenticated handoff into a new, isolated
 * PostgreSQL clone. It does not start services or modify the source database.
 * The original master key is read only from inherited FD 3; source and target
 * connection strings arrive through FD 4 and FD 5 respectively. */
import {readFileSync} from 'node:fs';
import {Pool,type PoolClient} from 'pg';
import {CANONICAL_READER_SOURCE,readerContextFingerprint,type MigrationReaderContext} from '../src/lib/workbench/private-migration-reader';
import {markOfflineClone,prepareOfflineClone,restorePrivateMigrationOfflineClone,offlineCreatedAtResolutions,type OfflineCloneIdentity,type PrivateMigrationRestoreOptions} from '../src/lib/workbench/private-migration-restore';
import type {SourceSnapshotDatabase,SourceSnapshotQuery} from '../src/lib/workbench/source-snapshot';
import {observeOfflineCloneSource,openOfflineCloneSource,installOfflineCloneMedia,verifyOfflineCloneMedia,disposeOfflineCloneSource} from './offline-clone-source';

type Request={action:'mark'|'prepare'|'restore';identity:OfflineCloneIdentity;sourcePath:string;sourceSha256:string;stageParent:string;mediaTarget:string};
function parseRequest(raw:string):Request{
 const value:unknown=JSON.parse(raw);if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('invalid_request');
 const item=value as Record<string,unknown>,keys=['action','identity','sourcePath','sourceSha256','stageParent','mediaTarget'];
 if(Object.keys(item).sort().join(',')!==keys.sort().join(',')||!['mark','prepare','restore'].includes(String(item.action))||!['sourcePath','sourceSha256','stageParent','mediaTarget'].every(key=>typeof item[key]==='string')||!item.identity||typeof item.identity!=='object'||Array.isArray(item.identity))throw new Error('invalid_request');
 const identity=item.identity as Record<string,unknown>,identityKeys=['sourceSystemIdentifier','targetSystemIdentifier','targetDatabaseOid','targetDatabaseName','targetNonce','sourceFreezeBackendPid'];
 if(Object.keys(identity).sort().join(',')!==identityKeys.sort().join(','))throw new Error('invalid_request');
 return item as unknown as Request;
}
function database(pool:Pool):SourceSnapshotDatabase{
 return {async transaction<T>(callback:(tx:SourceSnapshotQuery)=>Promise<T>):Promise<T>{
  const client:PoolClient=await pool.connect();try{
   await client.query('BEGIN');
   const tx:SourceSnapshotQuery={async query(sql,parameters){const result=await client.query(sql,parameters);return {rows:result.rows as Record<string,unknown>[]};}};
   try{const result=await callback(tx);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
  }finally{client.release();}
 }};
}
async function input(){let text='';for await(const chunk of process.stdin){text+=Buffer.from(chunk).toString('utf8');if(Buffer.byteLength(text)>16384)throw new Error('invalid_request');}return parseRequest(text);}
async function run(){
 if(process.platform==='win32')throw new Error('linux_required');
 const request=await input();
 function descriptor(fd:number){const bytes=readFileSync(fd);try{const value=new TextDecoder('utf-8',{fatal:true}).decode(bytes).replace(/\r?\n$/,'');if(!value||value.length>30000||/[\r\n\0]/.test(value))throw new Error('database_configuration_missing');return value;}finally{bytes.fill(0);}}
 const sourceUrl=descriptor(4),targetUrl=descriptor(5);
 const sourcePool=new Pool({connectionString:sourceUrl,max:1,connectionTimeoutMillis:10000}),targetPool=new Pool({connectionString:targetUrl,max:1,connectionTimeoutMillis:10000});
 const source=database(sourcePool),target=database(targetPool);
 try{
  if(request.action==='mark'){await markOfflineClone(source,target,request.identity);return {ok:true,action:'mark'};}
  if(request.action==='prepare'){await prepareOfflineClone(source,target,request.identity);return {ok:true,action:'prepare'};}
  const keyBytes=readFileSync(3);let master='';try{master=new TextDecoder('utf-8',{fatal:true}).decode(keyBytes).replace(/\r?\n$/,'');}finally{keyBytes.fill(0);}
  if(master.length<32||master.length>30000||/[\r\n\0]/.test(master))throw new Error('master_invalid');
  const observed=await observeOfflineCloneSource({sourcePath:request.sourcePath,expectedSourceSha256:request.sourceSha256,masterKey:master});
  const candidate=await openOfflineCloneSource({sourcePath:request.sourcePath,expectedSourceSha256:request.sourceSha256,sourceReview:observed.sourceReview,masterKey:master,stageParent:request.stageParent});
  try{
   const empty:MigrationReaderContext={topics:[],digests:[],items:[]};
   const options:PrivateMigrationRestoreOptions={packet:candidate.packet,target,applicationMasterKey:master,identityPolicy:'preserve',sessionPolicy:'preserve',executionPolicy:'isolated-rehearsal',reader:{baseline:{verification:{verified:true,sourceId:CANONICAL_READER_SOURCE,sha256:readerContextFingerprint(empty)},context:empty}},mode:'plan'};
   let plan=await restorePrivateMigrationOfflineClone(options,source,request.identity),resolutions=offlineCreatedAtResolutions(plan.plan);
   if(Object.keys(resolutions).length)plan=await restorePrivateMigrationOfflineClone(options,source,request.identity,resolutions);
   if(!plan.plan.canApply){const codes=[...new Set(plan.plan.blockingCodes.concat(plan.plan.reader.issues.filter(x=>x.status==='blocked').map(x=>x.code) as never[]))];return {ok:false,action:'restore',code:'review_required',blockingCodes:codes};}
   const media=await installOfflineCloneMedia(candidate,request.mediaTarget);
   const result=await restorePrivateMigrationOfflineClone({...options,mode:'fixture-only',expectedPlanSha256:plan.plan.planSha256},source,request.identity,resolutions);
   if(!result.applied)throw new Error('restore_not_applied');
   const verified=await verifyOfflineCloneMedia(candidate,request.mediaTarget);
   if(verified.files!==media.files||verified.bytes!==media.bytes||verified.inventorySha256!==media.inventorySha256)throw new Error('media_verification_failed');
   return {ok:true,action:'restore',databaseSha256:result.restoredDataSha256,protectedPublicSha256:result.protectedPublicSha256,media,readerMapsRebuilt:result.readerMapsRebuilt,readerQueueRebuilt:result.readerQueueRebuilt};
  }finally{await disposeOfflineCloneSource(candidate);master='';}
 }finally{await sourcePool.end();await targetPool.end();}
}
run().then(result=>{process.stdout.write(JSON.stringify(result)+'\n');if(!result.ok)process.exitCode=1;}).catch(error=>{const code=error&&typeof error==='object'&&'code' in error&&typeof error.code==='string'&&/^[a-z_]+$/.test(error.code)?error.code:'offline_clone_failed';process.stderr.write(JSON.stringify({ok:false,code})+'\n');process.exitCode=1;});
