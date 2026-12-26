import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,mkdtemp,mkdir,writeFile,realpath,lstat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {statements} from '../src/lib/workbench/schema-sql.mjs';
import {captureSourceSnapshot,type SourceSnapshotDatabase,type SourceSnapshotFrame,type SourceSnapshotManifest} from '../src/lib/workbench/source-snapshot';
import {createSourceSnapshotArchiveWriter} from '../src/lib/workbench/source-snapshot-archive';
import {collectSourceSnapshotMedia,type SourceSnapshotMediaFileStart} from '../src/lib/workbench/source-snapshot-media';
import {verifyPrivateMigrationPacket,getVerifiedPrivateMigrationPacket,privateMigrationPacketAcceptsMaster,PrivateMigrationPacketError,type PrivateMigrationSourceSchema,type VerifiedPrivateMigrationPacket,type PrivateMigrationPacketLimits} from '../src/lib/workbench/private-migration-packet';

const master='packet-fixture-key-only-'+randomUUID()+randomUUID(),marker='PACKET_PRIVATE_FIXTURE_NEVER_IN_ERRORS',sha=(value:unknown)=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const clone=<T>(value:T):T=>structuredClone(value);
type Fixture={trusted:PrivateMigrationSourceSchema;frames:Record<string,unknown>[];bytes:Buffer};
const fixtures=new Map<string,Promise<Fixture>>();
const adapter=(db:PGlite):SourceSnapshotDatabase=>({transaction:callback=>db.transaction(tx=>callback({query:async(sql,parameters)=>({rows:(await tx.query(sql,parameters)).rows as Record<string,unknown>[]})}))});
async function capture(db:PGlite){const frames:SourceSnapshotFrame[]=[];let manifest:SourceSnapshotManifest|undefined;await captureSourceSnapshot({database:adapter(db),limits:{pageSize:1},sink:{async write(frame){frames.push(frame);},async complete(value){manifest=value;},async abort(){frames.length=0;}}});assert.ok(manifest);return {frames,manifest};}
async function initialize(db:PGlite,shape:15|21|22,indexSubset=false){
  const file=await readFile(new URL('../scripts/migrate.mjs',import.meta.url),'utf8'),sql=file.match(/const sql = `([\s\S]*?)`;/);assert.ok(sql);await db.exec(sql[1]);await db.exec(statements.join(';\n'));
  if(shape>=21)for(const path of ['../src/lib/workbench/execution-policy.ts','../src/lib/workbench/reader-sync.ts']){
    const source=await readFile(new URL(path,import.meta.url),'utf8');
    for(const match of source.matchAll(/client\.query\(`(CREATE[\s\S]*?)`\)/g))await db.exec(match[1]);
    for(const match of source.matchAll(/client\.query\('(CREATE INDEX[^']*)'\)/g))await db.exec(match[1]);
  }
  if(shape===22){const source=await readFile(new URL('../src/lib/workbench/native-drafts.ts',import.meta.url),'utf8'),sql=source.match(/client\.query\(`(CREATE TABLE[^`]+)`\)/);assert.ok(sql);await db.exec(sql[1]);}
  if(indexSubset)await db.exec('DROP INDEX idx_topics_enabled; DROP INDEX wb_records_kind_date');
}
async function seal(frames:Record<string,unknown>[],id=(frames[0] as {id:string}).id){const chunks:Buffer[]=[];const writer=await createSourceSnapshotArchiveWriter({masterKey:master,id,sink:{async write(bytes){chunks.push(Buffer.from(bytes));},async abort(){chunks.length=0;}}});for(const frame of frames)await writer.write(frame);await writer.finish();return Buffer.concat(chunks);}
async function* source(bytes:Uint8Array,chunk=193){for(let offset=0;offset<bytes.length;offset+=chunk)yield bytes.subarray(offset,offset+chunk);}
async function decode(fixture:Fixture,bytes=fixture.bytes,limits?:Partial<PrivateMigrationPacketLimits>){return verifyPrivateMigrationPacket({source:source(bytes),masterKey:master,trustedSourceSchemas:[fixture.trusted],...(limits?{limits}:{})});}
function error(code:string){return (error:unknown)=>{assert.ok(error instanceof PrivateMigrationPacketError);assert.equal(error.code,code);assert.doesNotMatch(String(error)+JSON.stringify(error),new RegExp(marker+'|'+master));assert.equal(Object.hasOwn(error,'cause'),false);return true;};}
function fixture(shape:15|21|22=15,indexSubset=false,withoutSecrets=false){const key=shape+':'+indexSubset+':'+withoutSecrets;let pending=fixtures.get(key);if(!pending){pending=(async()=>{
  const db=new PGlite();await db.waitReady;try{
    await initialize(db,shape,indexSubset);const trusted=(await capture(db)).frames[0] as PrivateMigrationSourceSchema;
    await db.query('INSERT INTO wb_users(id,email,name,password_hash,created_at) VALUES($1,$2,$3,$4,$5)',['packet-owner','fixture@example.invalid','Fixture',marker,'2026-10-28 08:43:41.123456+00']);
    await db.query('INSERT INTO wb_agents(id,name,token_hash,scopes) VALUES($1,$2,$3,$4::jsonb)',['agent-fixture','Fixture',marker,JSON.stringify(Array.from({length:16},(_,index)=>'scope-'+index))]);
    await db.query('INSERT INTO topics(id,name,slug) VALUES(800,$1,$2)',['Topic','packet-fixture']);await db.exec("INSERT INTO digests(id,topic_id,digest_date) VALUES(9,800,'2026-10-28'); INSERT INTO digest_items(id,digest_id,title,source_url) VALUES(9,9,'Actual fixture','https://example.test/article'); INSERT INTO page_views(id,path) VALUES(9007199254740993123,'/fixture')");
    const body='{"title":"'+marker+'","large":900719925474099312345,"body":"'+('private paragraph '.repeat(200))+'"}';
    await db.query('INSERT INTO wb_records(id,kind,data,revision,created_at,updated_at,deleted_at) VALUES($1,$2,$3::jsonb,2,$4,$4,$4)',['archived-project','projects',body,'2026-10-28 08:43:41.123456+00']);
    for(const revision of [1,2])await db.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id,created_at) VALUES($1,$2,$3::jsonb,$4,$5)',['archived-project',revision,body,'packet-owner','2026-10-28 08:43:41.123456+00']);
    if(!withoutSecrets)await db.query('INSERT INTO wb_record_secrets(record_id,encrypted,names) VALUES($1,$2,$3::jsonb)',['archived-project','v1.opaque-fixture-ciphertext.'+marker,'["apiKey"]']);
    await db.query('INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint,result) VALUES($1,$2,$3,$4,$5::jsonb)',['packet-owner','test','same-key',marker,'{"n":900719925474099312345}']);
    const storageKey=randomUUID()+'.png',assetId='asset-'+randomUUID(),original=Buffer.from('original\0bytes\n'+marker),assetSha=createHash('sha256').update(original).digest('hex');
    await db.query('INSERT INTO wb_records(id,kind,data,deleted_at) VALUES($1,$2,$3::jsonb,$4)',[assetId,'assets',JSON.stringify({name:'private original',storageKey,size:original.length,sha256:assetSha}),'2026-10-28T00:00:00Z']);
    const data=await capture(db),id=randomUUID(),start={storageKey,assetIds:[assetId],archivedAssetIds:[assetId],association:'referenced',requiresReview:false,size:original.length,expectedSha256:assetSha};
    const {expectedSha256:_,...withoutExpected}=start;const files=[{...withoutExpected,sha256:assetSha,copyReceiptVerified:true}],media={version:1,kind:'reader-workbench-source-media',complete:true,cutoverFrozen:false,consistency:'asset-snapshot-and-stable-directory-inventory',integrity:'source-and-sink-receipt',assetReferences:1,archivedAssetReferences:1,referencedFiles:1,unreferencedFiles:0,fileCount:1,totalBytes:original.length,inventorySha256:sha(files)};
    const frames:Record<string,unknown>[]=[{type:'capture-context',format:'reader-private-source-artifact/1',id,ownerId:'packet-owner',namespace:'a'.repeat(64),mode:'rehearsal',cutoverFrozen:false},...data.frames,{type:'media-file',...start},{type:'media-chunk',storageKey,index:0,base64:original.subarray(0,7).toString('base64')},{type:'media-chunk',storageKey,index:1,base64:original.subarray(7).toString('base64')},{type:'media-file-end',storageKey,size:original.length,sha256:assetSha,chunks:2},{type:'archive-manifest',format:'reader-private-source-artifact/1',complete:true,mode:'rehearsal',cutoverFrozen:false,sourceMediaInitialized:false,database:data.manifest,media}];
    return {trusted,frames,bytes:await seal(frames)};
  }finally{await db.close();}
})();fixtures.set(key,pending);}return pending;}

let emptyMediaPending:Promise<Fixture>|undefined;
function emptyMediaFixture(){return emptyMediaPending??=(async()=>{
  const f=await fixture(),root=await mkdtemp(join(tmpdir(),'reader-packet-empty-fixture-')),fixtureMarker='reader-packet-empty-media-fixture-v1\n';
  await writeFile(join(root,'.fixture'),fixtureMarker,{flag:'wx',mode:0o600});
  try{
    const mediaRoot=join(root,'media');await mkdir(mediaRoot,{mode:0o700});const existing=f.frames.find(frame=>frame.type==='media-file') as unknown as SourceSnapshotMediaFileStart;
    const original=Buffer.concat(f.frames.filter(frame=>frame.type==='media-chunk'&&frame.storageKey===existing.storageKey).map(frame=>Buffer.from(frame.base64 as string,'base64'))),emptyKey=randomUUID()+'.png';
    await writeFile(join(mediaRoot,existing.storageKey),original,{flag:'wx',mode:0o600});await writeFile(join(mediaRoot,emptyKey),Buffer.alloc(0),{flag:'wx',mode:0o600});
    const mediaFrames:Record<string,unknown>[]=[];let current:SourceSnapshotMediaFileStart|undefined,size=0,chunks=0,hash=createHash('sha256');
    const media=await collectSourceSnapshotMedia({approvedRoot:await realpath(mediaRoot),assets:[{id:existing.assetIds[0],storageKey:existing.storageKey,size:existing.size,sha256:existing.expectedSha256!,archived:true}],sink:{
      async startFile(entry){assert.equal(current,undefined);current=entry;size=0;chunks=0;hash=createHash('sha256');mediaFrames.push({type:'media-file',...entry});},
      async writeChunk(bytes){assert.ok(current);mediaFrames.push({type:'media-chunk',storageKey:current.storageKey,index:chunks++,base64:Buffer.from(bytes).toString('base64')});size+=bytes.length;hash.update(bytes);},
      async finishFile(){assert.ok(current);const receipt={size,sha256:hash.digest('hex')};mediaFrames.push({type:'media-file-end',storageKey:current.storageKey,...receipt,chunks});current=undefined;return receipt;},
      async abortCapture(){mediaFrames.length=0;},
    }});
    const emptyStart=mediaFrames.find(frame=>frame.type==='media-file'&&frame.storageKey===emptyKey)!,emptyEnd=mediaFrames.find(frame=>frame.type==='media-file-end'&&frame.storageKey===emptyKey)!;
    assert.equal(emptyStart.size,0);assert.deepEqual(emptyStart.assetIds,[]);assert.equal(emptyEnd.chunks,0);assert.equal(emptyEnd.sha256,createHash('sha256').digest('hex'));
    const {files:_,...mediaSummary}=media,frames=[...f.frames.filter(frame=>!String(frame.type).startsWith('media-')&&frame.type!=='archive-manifest'),...mediaFrames,{...f.frames.at(-1),media:mediaSummary}];return {trusted:f.trusted,frames,bytes:await seal(frames)};
  }finally{
    const checked=await realpath(root);assert.equal(dirname(checked).toLowerCase(),(await realpath(tmpdir())).toLowerCase());assert.ok(basename(checked).startsWith('reader-packet-empty-fixture-'));assert.equal((await lstat(checked)).isSymbolicLink(),false);assert.equal(await readFile(join(checked,'.fixture'),'utf8'),fixtureMarker);await rm(checked,{recursive:true,force:false});
  }
})();}

for(const shape of [15,21,22] as const)test('fresh trusted '+shape+'-table schema authenticates typed rows, histories and archived media without landing files',async()=>{
  const f=await fixture(shape),packet=await decode(f),data=getVerifiedPrivateMigrationPacket(packet);
  assert.equal(packet.tableCount,shape);assert.equal(packet.mediaCoverage,'verified-not-restored');assert.equal(data.schema.serverVersion,'180006');assert.equal(data.media.files.length,1);assert.equal(data.media.files[0].archivedAssetIds.length,1);assert.equal(data.media.summary.archivedAssetReferences,1);
  assert.doesNotMatch(JSON.stringify(packet),new RegExp(marker+'|'+master+'|opaque-fixture'));assert.equal(data.tables.find(table=>table.name==='wb_record_versions')!.rows.length,2);
  assert.ok(data.tables.find(table=>table.name==='wb_records')!.rows.some(row=>row.some(cell=>cell?.includes('900719925474099312345'))));assert.equal(data.tables.find(table=>table.name==='page_views')!.rows[0][0],'9007199254740993123');assert.ok(data.tables.find(table=>table.name==='wb_users')!.rows[0].some(cell=>cell?.includes('.123456')));
  assert.ok(Object.isFrozen(data)&&Object.isFrozen(data.tables[0].rows));assert.throws(()=>getVerifiedPrivateMigrationPacket({...packet}),error('not_verified'));assert.throws(()=>getVerifiedPrivateMigrationPacket({} as VerifiedPrivateMigrationPacket),error('not_verified'));
});

test('independently generated legal performance-index subset profile is supported without treating package metadata as trust',async()=>{
  const f=await fixture(21,true);assert.equal((await decode(f)).tableCount,21);
  const other=await fixture(21);await assert.rejects(verifyPrivateMigrationPacket({source:source(f.bytes),masterKey:master,trustedSourceSchemas:[other.trusted]}),error('schema_mismatch'));
  assert.equal((await verifyPrivateMigrationPacket({source:source(f.bytes),masterKey:master,trustedSourceSchemas:[other.trusted,f.trusted]})).tableCount,21);
});

test('wrong master, changed final tag, truncation and header/context identity mismatch never return capabilities',async()=>{
  const f=await fixture();await assert.rejects(verifyPrivateMigrationPacket({source:source(f.bytes),masterKey:master+'wrong',trustedSourceSchemas:[f.trusted]}),error('invalid_packet'));
  const tampered=Buffer.from(f.bytes);tampered[tampered.length-1]^=1;await assert.rejects(decode(f,tampered),error('invalid_packet'));await assert.rejects(decode(f,f.bytes.subarray(0,-12)),error('invalid_packet'));
  await assert.rejects(decode(f,await seal(clone(f.frames),randomUUID())),error('integrity_failed'));
});

test('the pre-tag prefix is provisional and inaccessible until all authentication bytes arrive',async()=>{
  const f=await fixture();let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(yes=>release=yes),ready=new Promise<void>(yes=>entered=yes);let resolved=false;
  async function* delayed(){yield f.bytes.subarray(0,-16);entered();await gate;yield f.bytes.subarray(-16);}
  const pending=verifyPrivateMigrationPacket({source:delayed(),masterKey:master,trustedSourceSchemas:[f.trusted]}).then(value=>{resolved=true;return value;});await ready;assert.equal(resolved,false);assert.throws(()=>getVerifiedPrivateMigrationPacket({} as VerifiedPrivateMigrationPacket),error('not_verified'));release();assert.equal((await pending).tableCount,15);
});

test('capture owner metadata is bound to the complete source Owner row',async()=>{
  const f=await fixture(),frames=clone(f.frames);frames[0].ownerId='different-owner';await assert.rejects(decode(f,await seal(frames)),error('integrity_failed'));
});

test('master binding survives an empty secret table without serializing a master, nonce or verifier',async()=>{
  const f=await fixture(15,false,true),packet=await decode(f),data=getVerifiedPrivateMigrationPacket(packet);
  assert.equal(data.tables.find(table=>table.name==='wb_record_secrets')!.rows.length,0);assert.equal(privateMigrationPacketAcceptsMaster(packet,master),true);assert.equal(privateMigrationPacketAcceptsMaster(packet,master+'wrong'),false);
  for(const invalid of ['', 'short', null, undefined, 123, Buffer.from(master), 'x'.repeat(30001)])assert.equal(privateMigrationPacketAcceptsMaster(packet,invalid),false);
  for(const forged of [{...packet},{},null,undefined])assert.equal(privateMigrationPacketAcceptsMaster(forged,master),false);
  assert.deepEqual(Object.keys(data).sort(),['archive','context','database','media','schema','tables']);assert.equal(Object.hasOwn(packet,'nonce'),false);assert.equal(Object.hasOwn(packet,'verifier'),false);assert.equal(Object.hasOwn(data,'nonce'),false);assert.equal(Object.hasOwn(data,'verifier'),false);assert.equal(JSON.stringify(packet).includes(master),false);assert.equal(JSON.stringify(data).includes(master),false);
  const second=await decode(f);assert.notEqual(second,packet);assert.equal(privateMigrationPacketAcceptsMaster(second,master),true);
});

test('actual collector zero-byte unreferenced file survives archive and packet verification',async()=>{
  const f=await emptyMediaFixture(),packet=await decode(f),data=getVerifiedPrivateMigrationPacket(packet),empty=data.media.files.find(file=>file.size===0)!;
  assert.equal(packet.mediaFiles,2);assert.equal(data.media.summary.unreferencedFiles,1);assert.ok(empty);assert.equal(empty.association,'unreferenced');assert.equal(empty.requiresReview,true);assert.deepEqual(empty.assetIds,[]);assert.deepEqual(empty.archivedAssetIds,[]);assert.equal(empty.sha256,createHash('sha256').digest('hex'));assert.equal(empty.copyReceiptVerified,true);assert.equal(data.media.files.find(file=>file.association==='referenced')!.size>0,true);
});

for(const mutation of ['nonempty-chunk','wrong-empty-sha','forged-reference'] as const)test('empty unreferenced file rejects '+mutation+' despite valid archive authentication',async()=>{
  const f=await emptyMediaFixture(),frames=clone(f.frames),startIndex=frames.findIndex(frame=>frame.type==='media-file'&&frame.size===0),start=frames[startIndex],end=frames.find(frame=>frame.type==='media-file-end'&&frame.storageKey===start.storageKey)!;
  if(mutation==='nonempty-chunk')frames.splice(startIndex+1,0,{type:'media-chunk',storageKey:start.storageKey,index:0,base64:Buffer.from('unexpected').toString('base64')});
  if(mutation==='wrong-empty-sha')end.sha256='0'.repeat(64);
  if(mutation==='forged-reference'){const referenced=frames.find(frame=>frame.type==='media-file'&&frame.association==='referenced')!;start.assetIds=referenced.assetIds;start.archivedAssetIds=referenced.archivedAssetIds;start.association='referenced';start.requiresReview=false;start.expectedSha256=createHash('sha256').digest('hex');}
  await assert.rejects(decode(f,await seal(frames)),error('integrity_failed'));
});

for(const mutation of ['row','count','global-hash','frame-bytes','sequence','unknown-column','unknown-table','extra-schema-property'] as const)test('valid authenticated archive with wrong '+mutation+' is rejected',async()=>{
  const f=await fixture(),frames=clone(f.frames),schema=frames.find(frame=>frame.type==='database-schema') as Record<string,any>,final=frames.at(-1) as Record<string,any>;
  if(mutation==='row'){const rows=frames.find(frame=>frame.type==='table-rows'&&frame.table==='wb_users')!;const cells=rows.cells as (string|null)[][];cells[0][3]=marker+'changed';}
  if(mutation==='count')final.database.totalRows++;
  if(mutation==='global-hash')final.database.dataSha256='0'.repeat(64);
  if(mutation==='frame-bytes')final.database.frameBytes++;
  if(mutation==='sequence')final.database.sequences[0].lastValue='2147483000';
  if(mutation==='unknown-column'){schema.tables[0].columns[0].type='text); DROP TABLE wb_users;--';}
  if(mutation==='unknown-table')schema.tables[0].name='untrusted_table';
  if(mutation==='extra-schema-property')schema.path='/SECRET/'+marker;
  await assert.rejects(decode(f,await seal(frames)),(actual:unknown)=>{assert.ok(actual instanceof PrivateMigrationPacketError);assert.ok(['schema_mismatch','invalid_packet','integrity_failed'].includes(actual.code));assert.doesNotMatch(String(actual)+JSON.stringify(actual),new RegExp(marker));return true;});
});

for(const mutation of ['offset','duplicate-pk','non-string-cell','missing-table-end','extra-frame','missing-manifest'] as const)test('valid GCM cannot conceal database ordering or completeness error '+mutation,async()=>{
  const f=await fixture(),frames=clone(f.frames),index=frames.findIndex(frame=>frame.type==='table-rows'&&frame.table==='wb_users'),rows=frames[index] as Record<string,any>;
  if(mutation==='offset')rows.offset=1;
  if(mutation==='duplicate-pk')rows.cells.push(clone(rows.cells[0]));
  if(mutation==='non-string-cell')rows.cells[0][1]=1;
  if(mutation==='missing-table-end')frames.splice(frames.findIndex(frame=>frame.type==='table-end'),1);
  if(mutation==='extra-frame')frames.push({type:'media-file',storageKey:randomUUID()+'.png'});
  if(mutation==='missing-manifest')frames.pop();
  await assert.rejects(decode(f,await seal(frames)),error('integrity_failed'));
});

for(const mutation of ['index','noncanonical-base64','bytes','size','sha','archival-association','missing-file','inventory','extra-media-property'] as const)test('authenticated media '+mutation+' must agree with bytes, DB assets and final manifest',async()=>{
  const f=await fixture(),frames=clone(f.frames),chunk=frames.find(frame=>frame.type==='media-chunk') as Record<string,any>,start=frames.find(frame=>frame.type==='media-file') as Record<string,any>,end=frames.find(frame=>frame.type==='media-file-end') as Record<string,any>,final=frames.at(-1) as Record<string,any>;
  if(mutation==='index')chunk.index=2;
  if(mutation==='noncanonical-base64')chunk.base64+='\n';
  if(mutation==='bytes')chunk.base64=Buffer.from('changed').toString('base64');
  if(mutation==='size')end.size++;
  if(mutation==='sha')end.sha256='0'.repeat(64);
  if(mutation==='archival-association')start.archivedAssetIds=[];
  if(mutation==='missing-file')for(let index=frames.length-1;index>=0;index--)if(String(frames[index].type).startsWith('media-'))frames.splice(index,1);
  if(mutation==='inventory')final.media.inventorySha256='0'.repeat(64);
  if(mutation==='extra-media-property')start.path='../'+marker;
  await assert.rejects(decode(f,await seal(frames)),(actual:unknown)=>{assert.ok(actual instanceof PrivateMigrationPacketError);assert.ok(['invalid_packet','integrity_failed'].includes(actual.code));assert.doesNotMatch(String(actual)+JSON.stringify(actual),new RegExp(marker));return true;});
});

test('limits and cancellation discard staged rows and return fixed non-sensitive errors',async()=>{
  const f=await fixture();for(const limits of [{rows:1},{rowsPerTable:1},{cellBytes:2},{mediaBytes:1},{mediaFileBytes:1},{mediaFiles:1,plaintextBytes:1024}])await assert.rejects(decode(f,f.bytes,limits),error('limit_exceeded'));
  const controller=new AbortController();controller.abort();await assert.rejects(verifyPrivateMigrationPacket({source:source(f.bytes),masterKey:master,trustedSourceSchemas:[f.trusted],signal:controller.signal}),error('cancelled'));
  const during=new AbortController();async function* interrupted(){yield f.bytes.subarray(0,2000);during.abort();yield f.bytes.subarray(2000);}
  await assert.rejects(verifyPrivateMigrationPacket({source:interrupted(),masterKey:master,trustedSourceSchemas:[f.trusted],signal:during.signal}),error('cancelled'));
  assert.equal((await decode(f)).tableCount,15);
});
