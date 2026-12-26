import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {createRequire,syncBuiltinESMExports} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,realpath,writeFile,readFile,readdir,lstat,rm,link,unlink,symlink,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {privateReleaseDDL} from '../src/lib/workbench/private-release-schema';
import {offlineRecoverySourceProfile,type OfflineRecoverySchemaProfile} from '../src/lib/workbench/offline-recovery-profiles';
import {captureSourceSnapshot,type SourceSnapshotDatabase,type SourceSnapshotFrame,type SourceSnapshotManifest} from '../src/lib/workbench/source-snapshot';
import {createSourceSnapshotArchiveWriter} from '../src/lib/workbench/source-snapshot-archive';
import {createFreezeStore} from '../src/lib/workbench/freeze-store';
import {verifyFinalSourcePackage} from '../src/lib/workbench/final-source-package';
import {verifyPrivateMigrationPacket} from '../src/lib/workbench/private-migration-packet';
import {finalSourceRecoveryMain,finalSourceRecoveryPlan,parseFinalSourceRecoveryOptions,recoverFinalSourcePackage,FinalSourceRecoveryError,type FinalSourceRecoveryProfile} from '../scripts/recover-final-source-package';

const marker='OFFLINE_RECOVERY_PRIVATE_FIXTURE_NEVER_ECHO',sha=(bytes:string|Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const child=promisify(execFile),cliEnvironment:NodeJS.ProcessEnv={NODE_ENV:'test',SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:tmpdir(),TMP:tmpdir(),WB_MASTER_KEY:marker,LOCAL_PGLITE_PATH:join(tmpdir(),'must-not-open-offline-recovery-database'),DATABASE_URL:'postgres://must-not-open.invalid/reader'};
const fixtureCache=new Map<string,Promise<Awaited<ReturnType<typeof makePacket>>>>();
const shapeName=(size:number)=>('pglite18-'+size) as OfflineRecoverySchemaProfile;
async function* chunks(bytes:Uint8Array){for(let offset=0;offset<bytes.length;offset+=319)yield bytes.subarray(offset,offset+319);}
async function makePacket(size:15|18|21|22,withMedia=false){
  const db=new PGlite();await db.waitReady;const master=marker+'-'+randomBytes(32).toString('hex'),ownerId='synthetic-offline-owner',id=randomUUID(),namespace=sha('synthetic-only');
  try{
    for(const sql of privateReleaseDDL)await db.query(sql);
    if(size<21){await db.query('DROP FUNCTION wb_reader_enqueue_digest() CASCADE');for(const name of ['wb_reader_item_map','wb_reader_sync_state','wb_reader_sync_queue'])await db.query('DROP TABLE '+name);}
    if(size<22)await db.query('DROP TABLE wb_publication_draft_state');
    if(size===15)for(const name of ['wb_execution_policy','wb_execution_usage','wb_execution_notifications'])await db.query('DROP TABLE '+name);
    await db.query('INSERT INTO wb_users(id,email,name,password_hash,created_at) VALUES($1,$2,$3,$4,$5)',[ownerId,'synthetic@example.invalid','Synthetic offline Owner',marker,'2026-10-01 01:02:03.123456+00']);
    await db.query('INSERT INTO wb_records(id,kind,data,revision,deleted_at) VALUES($1,$2,$3::jsonb,2,$4)',['synthetic-project','projects','{"body":"'+marker+'","large":900719925474099312345}','2026-10-01T00:00:00Z']);
    await db.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id) VALUES($1,1,$2::jsonb,$3)',['synthetic-project','{"body":"'+marker+' original"}',ownerId]);
    const frames:SourceSnapshotFrame[]=[];let database:SourceSnapshotManifest|undefined;
    const adapter:SourceSnapshotDatabase={transaction:callback=>db.transaction(tx=>callback({query:async(sql,parameters)=>({rows:(await tx.query(sql,parameters)).rows as Record<string,unknown>[]})}))};
    await captureSourceSnapshot({database:adapter,sink:{async write(frame){frames.push(frame);},async complete(value){database=value;},async abort(){frames.length=0;}}});assert.ok(database);
    const generated=frames.find(frame=>frame.type==='database-schema')!;assert.equal(generated.type,'database-schema');const trusted=offlineRecoverySourceProfile(shapeName(size));assert.equal(trusted.schemaSha256,generated.schemaSha256);assert.deepEqual(trusted.tables,generated.tables);assert.deepEqual(trusted.schemaObjects,generated.schemaObjects);assert.deepEqual(trusted.optionalTablesAbsent,generated.optionalTablesAbsent);
    const output:Buffer[]=[];const writer=await createSourceSnapshotArchiveWriter({id,masterKey:master,sink:{async write(value){output.push(Buffer.from(value));},async abort(){output.length=0;}}});
    await writer.write({type:'capture-context',format:'reader-private-source-artifact/1',id,ownerId,namespace,mode:'rehearsal',cutoverFrozen:false});for(const frame of frames)await writer.write(frame);
    const files:Record<string,unknown>[]=[],original=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
    if(withMedia){const storageKey=randomUUID()+'.png',entry={storageKey,assetIds:[],archivedAssetIds:[],association:'unreferenced',requiresReview:true,size:original.length};await writer.write({type:'media-file',...entry,expectedSha256:null});await writer.write({type:'media-chunk',storageKey,index:0,base64:original.toString('base64')});await writer.write({type:'media-file-end',storageKey,size:original.length,sha256:sha(original),chunks:1});files.push({...entry,sha256:sha(original),copyReceiptVerified:true});}
    const media={version:1,kind:'reader-workbench-source-media',complete:true,cutoverFrozen:false,consistency:'asset-snapshot-and-stable-directory-inventory',integrity:'source-and-sink-receipt',assetReferences:0,archivedAssetReferences:0,referencedFiles:0,unreferencedFiles:files.length,fileCount:files.length,totalBytes:withMedia?original.length:0,inventorySha256:sha(JSON.stringify(files))};
    await writer.write({type:'archive-manifest',format:'reader-private-source-artifact/1',complete:true,mode:'rehearsal',cutoverFrozen:false,sourceMediaInitialized:false,database,media});const archive=await writer.finish(),encrypted=Buffer.concat(output);
    return {master,ownerId,id,namespace,trusted,encrypted,archive,database,media};
  }finally{await db.close();}
}
const packet=(size:15|18|21|22=15,withMedia=false)=>{const key=size+':'+withMedia;let found=fixtureCache.get(key);if(!found){found=makePacket(size,withMedia);fixtureCache.set(key,found);}return found;};
async function workspace(body:(root:string,selected:FinalSourceRecoveryProfile,f:Awaited<ReturnType<typeof makePacket>>)=>Promise<void>,size:15|18|21|22=15,withMedia=false){
  const f=await packet(size,withMedia),root=await realpath(await mkdtemp(join(await realpath(tmpdir()),'reader-offline-recovery-fixture-'))),fixtureMarker=randomUUID();await chmod(root,0o700);
  const selected:FinalSourceRecoveryProfile={format:'reader-final-source-recovery/1',sourceId:sha('synthetic-physical-source'),bootId:randomUUID(),instanceId:randomUUID(),jobId:randomUUID(),artifactId:f.id,schemaProfile:shapeName(size)};
  try{
    const store=createFreezeStore({privateRoot:join(root,'fixture-only-store'),masterKey:f.master,source:{sourceId:selected.sourceId,bootId:selected.bootId,instanceId:selected.instanceId}}),at=f.archive.header.createdAt;
    await store.beginIntent({jobId:selected.jobId,startedAt:new Date(Date.parse(at)-1000).toISOString()});for(const stage of ['draining','snapshotting','closing'] as const)await store.persistStage({jobId:selected.jobId,stage,at});
    const receipt=await store.finish({jobId:selected.jobId,snapshot:{artifactId:f.id,cipherSha256:sha(f.encrypted),plaintextSha256:f.archive.plaintextSha256,databaseSha256:f.database.dataSha256,schemaSha256:f.database.schemaSha256},drained:{drainedAt:at,counts:{operations:0,database:0,worker:0,media:0}},async close(){}});
    // This is a disposable test-only receipt store, never an application source/fence.
    const fixtureStore=join(root,'fixture-only-store');assert.equal((await lstat(fixtureStore)).isSymbolicLink(),false);await rm(fixtureStore,{recursive:true,force:false});
    const summary={id:f.id,createdAt:at,mode:'rehearsal',cutoverFrozen:false,sourceMediaInitialized:false,database:{tables:size,rows:f.database.totalRows,schemaHash:f.database.schemaSha256,dataHash:f.database.dataSha256},media:{files:f.media.fileCount,bytes:f.media.totalBytes,referenced:f.media.referencedFiles,unreferenced:f.media.unreferencedFiles},archive:{bytes:f.encrypted.length,cipherHash:sha(f.encrypted),plainHash:f.archive.plaintextSha256,frames:f.archive.frames},downloadUrl:'/api/workbench/source-snapshots?id='+f.id};
    const unsigned={version:1,id:f.id,ownerId:f.ownerId,namespace:f.namespace,summary},seed=createHash('sha256').update(f.master).digest(),key=createHmac('sha256',seed).update('reader-workbench:source-snapshot:metadata:v1').digest(),signature=createHmac('sha256',key).update(JSON.stringify(unsigned)).digest('hex');seed.fill(0);key.fill(0);
    const write=(name:string,value:string|Uint8Array)=>writeFile(join(root,name),value,{flag:'wx',mode:0o600});await write('.reader-final-source-recovery','reader-final-source-recovery-v1\n');await write('recovery-profile.json',JSON.stringify(selected));await write('closed.json',JSON.stringify(receipt));await write('metadata.json',JSON.stringify({...unsigned,signature}));await write('master-key.json',JSON.stringify({format:'reader-source-master-key/1',masterKey:f.master}));await write('archive.rwbs',f.encrypted);await write('.test-owned-marker',fixtureMarker);
    // The guard deliberately rejects unknown files, so retain the cleanup marker in memory.
    await unlink(join(root,'.test-owned-marker'));await body(root,selected,f);
  }finally{const actual=await realpath(root);assert.equal(dirname(actual).toLowerCase(),(await realpath(tmpdir())).toLowerCase());assert.ok(basename(actual).startsWith('reader-offline-recovery-fixture-'));assert.equal((await lstat(actual)).isSymbolicLink(),false);assert.equal(await readFile(join(actual,'.reader-final-source-recovery'),'utf8'),'reader-final-source-recovery-v1\n');await rm(actual,{recursive:true,force:false});}
}
function fixed(...codes:string[]){return(error:unknown)=>{assert.ok(error instanceof FinalSourceRecoveryError);assert.ok(codes.includes(error.code),error.code);assert.doesNotMatch(String(error)+JSON.stringify(error),/OFFLINE_RECOVERY_PRIVATE|[A-Z]:\\|postgres:|synthetic-project/);return true;};}
const noOutput=async(root:string)=>assert.equal((await readdir(root)).some(name=>name==='recovered-final-source.rwbfp'||name.startsWith('.pending-recovered-')||name==='.recovery-active'),false);

test('default plan and import require no file/environment secret, database or network operations',async()=>{
  const require=createRequire(import.meta.url),fs=require('node:fs/promises') as Record<string,unknown>,saved=new Map<string,unknown>();let calls=0;
  for(const name of ['lstat','realpath','readdir','open','link','unlink']){saved.set(name,fs[name]);fs[name]=async()=>{calls++;throw Error(marker);};}syncBuiltinESMExports();
  try{assert.deepEqual(await finalSourceRecoveryMain([]),finalSourceRecoveryPlan());assert.deepEqual(await finalSourceRecoveryMain(['--profile='+join(tmpdir(),'missing','recovery-profile.json')]),finalSourceRecoveryPlan());assert.equal(calls,0);}finally{for(const[name,value]of saved)fs[name]=value;syncBuiltinESMExports();}
  assert.equal((globalThis as Record<string,unknown>).readerEmbedded,undefined);assert.equal((globalThis as Record<string,unknown>).readerPool,undefined);
  for(const args of [['--execute'],['--execute','--execute'],['--master-key='+marker],['--profile=relative/recovery-profile.json'],['--profile='+join(tmpdir(),'arbitrary.json')]])assert.throws(()=>parseFinalSourceRecoveryOptions(args),fixed('invalid_options'));
  const source=await readFile(new URL('../scripts/recover-final-source-package.ts',import.meta.url),'utf8');assert.doesNotMatch(source,/process\.env|from\s+['"][^'"]*(?:\/db|instrumentation|worker|pglite|child_process|\bnet\b|\bhttp\b)/);
});

test('actual tsx CLI entry prints a pure plan and executes only an explicit private fixture profile',async()=>{
  const missing=join(tmpdir(),'missing-offline-recovery-'+randomUUID(),'recovery-profile.json');for(const args of [[],['--profile='+missing]]){const result=await child(process.execPath,['--import','tsx','scripts/recover-final-source-package.ts',...args],{cwd:process.cwd(),env:cliEnvironment,windowsHide:true,timeout:30000});assert.equal(result.stderr,'');assert.deepEqual(JSON.parse(result.stdout),finalSourceRecoveryPlan());}
  await workspace(async root=>{const result=await child(process.execPath,['--import','tsx','scripts/recover-final-source-package.ts','--execute','--profile='+join(root,'recovery-profile.json')],{cwd:process.cwd(),env:cliEnvironment,windowsHide:true,timeout:30000});assert.equal(result.stderr,'');const report=JSON.parse(result.stdout);assert.equal(report.completed,true);assert.equal(report.sourceDatabaseOpened,false);assert.equal(report.sourceArchiveVerified,true);assert.equal(report.outputSha256,sha(await readFile(join(root,'recovered-final-source.rwbfp'))));assert.doesNotMatch(result.stdout,/OFFLINE_RECOVERY_PRIVATE|[A-Z]:\\|postgres:/);});
});

for(const size of [15,18,21,22] as const)test('offline recovery authenticates fresh '+size+'-table schema and preserves original encrypted artifact/receipt',async()=>workspace(async(root,selected,f)=>{
  const before=await Promise.all(['closed.json','metadata.json','archive.rwbs','master-key.json'].map(name=>readFile(join(root,name))));const result=await recoverFinalSourcePackage(join(root,'recovery-profile.json'));assert.equal(result.completed,true);assert.equal(result.sourceArchiveVerified,true);assert.equal(result.originalCiphertextPreserved,true);assert.equal(result.sourceDatabaseOpened,false);assert.equal(result.sourceFenceChanged,false);assert.equal(result.plaintextFilesWritten,false);
  const output=await readFile(join(root,'recovered-final-source.rwbfp'));assert.equal(result.outputSha256,sha(output));assert.equal(output.includes(Buffer.from(marker)),false);assert.equal(output.includes(Buffer.from(f.master)),false);
  const encrypted:Buffer[]=[];const decoded=await verifyFinalSourcePackage({source:chunks(output),masterKey:f.master,expectedSourceId:selected.sourceId,sink:{async write(bytes){encrypted.push(Buffer.from(bytes));},async complete(){},async abort(){encrypted.length=0;}}});assert.equal(decoded.receipt.bootId,selected.bootId);assert.equal(decoded.receipt.instanceId,selected.instanceId);assert.equal(decoded.receipt.jobId,selected.jobId);assert.deepEqual(Buffer.concat(encrypted),f.encrypted);
  assert.equal((await verifyPrivateMigrationPacket({source:chunks(Buffer.concat(encrypted)),masterKey:f.master,trustedSourceSchemas:[f.trusted]})).tableCount,size);assert.deepEqual(await Promise.all(['closed.json','metadata.json','archive.rwbs','master-key.json'].map(name=>readFile(join(root,name)))),before);
  assert.deepEqual((await readdir(root)).sort(),['.reader-final-source-recovery','archive.rwbs','closed.json','master-key.json','metadata.json','recovered-final-source.rwbfp','recovery-profile.json'].sort());await assert.rejects(recoverFinalSourcePackage(join(root,'recovery-profile.json')),fixed('output_exists'));
},size));

test('expected identity tuple, receipt MAC, original master and fixed schema cannot be substituted',async()=>{
  for(const mutate of ['boot','instance','job','artifact','source','mac','master','schema','extra'] as const)await workspace(async(root,selected,f)=>{
    if(['boot','instance','job','artifact','source','schema','extra'].includes(mutate)){const changed:Record<string,unknown>={...selected};if(mutate==='source')changed.sourceId='b'.repeat(64);else if(mutate==='schema')changed.schemaProfile='pglite18-22';else if(mutate==='extra')changed.path=join(root,'arbitrary');else changed[mutate==='boot'?'bootId':mutate==='instance'?'instanceId':mutate==='job'?'jobId':'artifactId']=randomUUID();await writeFile(join(root,'recovery-profile.json'),JSON.stringify(changed));}
    else if(mutate==='mac'){const receipt=JSON.parse(await readFile(join(root,'closed.json'),'utf8'));receipt.mac='0'.repeat(64);await writeFile(join(root,'closed.json'),JSON.stringify(receipt));}
    else await writeFile(join(root,'master-key.json'),JSON.stringify({format:'reader-source-master-key/1',masterKey:f.master+'wrong'}));
    await assert.rejects(recoverFinalSourcePackage(join(root,'recovery-profile.json')),fixed('identity_mismatch','invalid_receipt','invalid_archive','invalid_profile'));await noOutput(root);
  });
});

test('archive truncation, changed ciphertext and metadata substitution never publish output',async()=>{
  for(const mutation of ['truncated','cipher','metadata'] as const)await workspace(async(root,_selected,f)=>{
    if(mutation==='metadata'){const metadata=JSON.parse(await readFile(join(root,'metadata.json'),'utf8'));metadata.summary.database.dataHash='0'.repeat(64);await writeFile(join(root,'metadata.json'),JSON.stringify(metadata));}
    else{const bytes=Buffer.from(f.encrypted);if(mutation==='cipher')bytes[bytes.length-1]^=1;await writeFile(join(root,'archive.rwbs'),mutation==='truncated'?bytes.subarray(0,-1):bytes);}
    await assert.rejects(recoverFinalSourcePackage(join(root,'recovery-profile.json')),fixed('invalid_archive','invalid_metadata'));await noOutput(root);
  });
});

test('input hardlinks, symlinks, unknown files and stale lock/staging are rejected without touching sources',async()=>{
  for(const mode of ['hardlink','symlink','unknown','lock','staging'] as const)await workspace(async(root)=>{
    if(mode==='hardlink'){const original=join(root,'archive.rwbs');await link(original,join(root,'linked.rwbs'));await unlink(join(root,'linked.rwbs'));const outer=join(dirname(root),'offline-hardlink-'+randomUUID());await link(original,outer);try{await assert.rejects(recoverFinalSourcePackage(join(root,'recovery-profile.json')),fixed('unsafe_input'));}finally{await unlink(outer);}}
    else if(mode==='symlink'){await unlink(join(root,'archive.rwbs'));await symlink(process.platform==='win32'?root:join(root,'closed.json'),join(root,'archive.rwbs'),process.platform==='win32'?'junction':'file');await assert.rejects(recoverFinalSourcePackage(join(root,'recovery-profile.json')),fixed('unsafe_input'));}
    else{const name=mode==='unknown'?'unexpected.json':mode==='lock'?'.recovery-active':'.pending-recovered-'+randomUUID()+'.rwbfp';await writeFile(join(root,name),'fixture',{mode:0o600});await assert.rejects(recoverFinalSourcePackage(join(root,'recovery-profile.json')),fixed(mode==='lock'?'recovery_busy':'unsafe_root'));await unlink(join(root,name));}
    await noOutput(root);
  });
});

test('original media is authenticated inside the ciphertext without landing image files',async()=>workspace(async(root,selected,f)=>{
  assert.equal(f.media.fileCount,1);await recoverFinalSourcePackage(join(root,'recovery-profile.json'));const file=await readFile(join(root,'recovered-final-source.rwbfp')),encrypted:Buffer[]=[];await verifyFinalSourcePackage({source:chunks(file),masterKey:f.master,expectedSourceId:selected.sourceId,sink:{async write(bytes){encrypted.push(Buffer.from(bytes));},async complete(){},async abort(){}}});const packet=await verifyPrivateMigrationPacket({source:chunks(Buffer.concat(encrypted)),masterKey:f.master,trustedSourceSchemas:[f.trusted]});assert.equal(packet.mediaFiles,1);assert.equal(packet.mediaBytes,f.media.totalBytes);assert.equal((await readdir(root)).some(name=>/\.png$/.test(name)),false);
},15,true));

test('staging write failure removes only unpublished output while an ambiguous publication preserves evidence',async()=>{
  for(const mode of ['write','link'] as const)await workspace(async(root)=>{
    const originals=await Promise.all(['closed.json','metadata.json','archive.rwbs','master-key.json'].map(name=>readFile(join(root,name)))),require=createRequire(import.meta.url),fs=require('node:fs/promises') as Record<string,unknown>,name=mode==='write'?'open':'link',original=fs[name] as (...args:unknown[])=>Promise<unknown>;
    fs[name]=async(...args:unknown[])=>{const result=await Reflect.apply(original,fs,args);if(mode==='link')throw Error(marker);if(String(args[0]).includes('.pending-recovered-'))Object.defineProperty(result,'write',{value:async()=>{throw Error(marker);}});return result;};syncBuiltinESMExports();
    try{await assert.rejects(recoverFinalSourcePackage(join(root,'recovery-profile.json')),fixed(mode==='write'?'io_failed':'publication_unconfirmed'));}finally{fs[name]=original;syncBuiltinESMExports();}
    assert.deepEqual(await Promise.all(['closed.json','metadata.json','archive.rwbs','master-key.json'].map(name=>readFile(join(root,name)))),originals);
    if(mode==='write')await noOutput(root);else{const names=await readdir(root);assert.ok(names.includes('recovered-final-source.rwbfp'));assert.ok(names.some(name=>name.startsWith('.pending-recovered-')));assert.equal(names.includes('.recovery-active'),false);}
  });
});
