import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,realpath,lstat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {createFreezeStore,type FreezeFinalReceipt} from '../src/lib/workbench/freeze-store';
import {createSourceSnapshotArchiveWriter,verifySourceSnapshotArchive} from '../src/lib/workbench/source-snapshot-archive';
import {createFinalSourcePackage,finalSourcePackageLength,verifyFinalSourcePackage,FinalSourcePackageError,type FinalSourcePackageResult} from '../src/lib/workbench/final-source-package';
import type {SourceSnapshotArtifactSummary} from '../src/lib/workbench/source-snapshot-control';

const master='final-package-fixture-'+randomBytes(32).toString('hex'),sourceId=randomBytes(32).toString('hex'),marker=randomUUID(),sha=(value:Uint8Array|string)=>createHash('sha256').update(value).digest('hex');
let fixtureRoot:string|undefined;
async function* parts(bytes:Uint8Array,size=37){for(let offset=0;offset<bytes.length;offset+=size)yield bytes.subarray(offset,offset+size);}
async function all(source:AsyncIterable<Uint8Array>){const chunks:Buffer[]=[];for await(const bytes of source)chunks.push(Buffer.from(bytes));return Buffer.concat(chunks);}
const fixture=(async()=>{
  fixtureRoot=await realpath(await mkdtemp(join(tmpdir(),'reader-final-package-fixture-')));await writeFile(join(fixtureRoot,'.fixture-marker'),marker,{flag:'wx'});const storeRoot=join(fixtureRoot,'store');await mkdir(storeRoot,{mode:0o700});
  const id=randomUUID(),encrypted:Buffer[]=[];const archive=await createSourceSnapshotArchiveWriter({id,masterKey:master,sink:{async write(bytes){encrypted.push(Buffer.from(bytes));},async abort(){encrypted.length=0;}}});await archive.write({type:'fixture-only',body:'fixture-private-original'});const sealed=await archive.finish(),source=Buffer.concat(encrypted);
  const snapshot:SourceSnapshotArtifactSummary={id,createdAt:sealed.header.createdAt,mode:'rehearsal',cutoverFrozen:false,sourceMediaInitialized:false,database:{tables:15,rows:0,schemaHash:sha('fixture-schema'),dataHash:sha('fixture-db')},media:{files:0,bytes:0,referenced:0,unreferenced:0},archive:{bytes:source.length,cipherHash:sha(source),plainHash:sealed.plaintextSha256,frames:sealed.frames},downloadUrl:'/api/workbench/source-snapshots?id='+id};
  const sourceIdentity={sourceId,bootId:randomUUID(),instanceId:randomUUID()},store=createFreezeStore({privateRoot:storeRoot,masterKey:master,source:sourceIdentity});const jobId=randomUUID(),startedAt=new Date(Date.parse(snapshot.createdAt)-1000).toISOString(),drainedAt=snapshot.createdAt;
  await store.beginIntent({jobId,startedAt});for(const stage of ['draining','snapshotting','closing'] as const)await store.persistStage({jobId,stage,at:drainedAt});let closeCount=0;
  const receipt=await store.finish({jobId,snapshot:{artifactId:id,cipherSha256:snapshot.archive.cipherHash,plaintextSha256:snapshot.archive.plainHash,databaseSha256:snapshot.database.dataHash,schemaSha256:snapshot.database.schemaHash},drained:{drainedAt,counts:{operations:0,database:0,worker:0,media:0}},async close(){closeCount++;}});assert.equal(closeCount,1);
  const packed=await all(createFinalSourcePackage({source:parts(source),masterKey:master,expectedSourceId:sourceId,receipt,snapshot}));return {source,receipt,snapshot,packed};
})();
after(async()=>{if(!fixtureRoot)return;const actual=await realpath(fixtureRoot),parent=await realpath(tmpdir());assert.equal(dirname(actual).toLowerCase(),parent.toLowerCase());assert.ok(basename(actual).startsWith('reader-final-package-fixture-'));assert.equal((await lstat(actual)).isSymbolicLink(),false);assert.equal(await readFile(join(actual,'.fixture-marker'),'utf8'),marker);await rm(actual,{recursive:true,force:false});});
function fixed(code:string){return (error:unknown)=>{assert.ok(error instanceof FinalSourcePackageError);assert.equal(error.code,code);assert.equal((String(error)+JSON.stringify(error)).includes(master),false);assert.equal((String(error)+JSON.stringify(error)).includes('fixture-private-original'),false);return true;};}
async function decode(bytes:Uint8Array,options:{masterKey?:string;expectedSourceId?:string;signal?:AbortSignal;failWrite?:boolean;complete?:(value:FinalSourcePackageResult)=>Promise<void>}={}){
  const received:Buffer[]=[];let completed=0,aborted=0;const promise=verifyFinalSourcePackage({source:parts(bytes),masterKey:options.masterKey||master,expectedSourceId:options.expectedSourceId||sourceId,signal:options.signal,sink:{async write(bytes){if(options.failWrite)throw new Error(master);received.push(Buffer.from(bytes));},async complete(value){completed++;await options.complete?.(value);},async abort(){aborted++;received.length=0;}}});return {promise,received,get completed(){return completed;},get aborted(){return aborted;}};
}
function editHeader(bytes:Buffer,mutate:(value:any)=>void){const length=bytes.readUInt32BE(8),header=JSON.parse(bytes.subarray(12,12+length).toString());mutate(header);const json=Buffer.from(JSON.stringify(header)),prefix=Buffer.alloc(12);bytes.copy(prefix,0,0,8);prefix.writeUInt32BE(json.length,8);return Buffer.concat([prefix,json,bytes.subarray(12+length)]);}

test('actual signed close receipt wraps original encrypted archive without claiming inner database validation',async()=>{
  const f=await fixture,decoded=await decode(f.packed),result=await decoded.promise;assert.equal(finalSourcePackageLength({masterKey:master,expectedSourceId:sourceId,receipt:f.receipt,snapshot:f.snapshot}),f.packed.length);assert.equal(result.receiptVerified,true);assert.equal(result.ciphertextVerified,true);assert.equal(result.sourceArchiveVerified,false);assert.equal(decoded.completed,1);assert.equal(decoded.aborted,0);assert.deepEqual(Buffer.concat(decoded.received),f.source);assert.deepEqual(result.receipt,f.receipt);assert.equal(Object.hasOwn(result.snapshot,'downloadUrl'),false);assert.equal(f.packed.includes(Buffer.from(master)),false);assert.equal(f.packed.includes(Buffer.from('fixture-private-original')),false);
  let content='';await verifySourceSnapshotArchive({source:parts(Buffer.concat(decoded.received)),masterKey:master,sink:{async write(frame){content=String(frame.body);},async complete(){},async abort(){content='';}}});assert.equal(content,'fixture-private-original');
});
test('one-byte boundary splits preserve the fixed header and inner ciphertext',async()=>{const f=await fixture,received:Buffer[]=[];await verifyFinalSourcePackage({source:parts(f.packed,1),masterKey:master,expectedSourceId:sourceId,sink:{async write(bytes){received.push(Buffer.from(bytes));},async complete(){},async abort(){}}});assert.deepEqual(Buffer.concat(received),f.source);});
test('wrong master, source identity, receipt and snapshot binding fail before provisional bytes',async()=>{
  const f=await fixture;for(const [bytes,options] of [[f.packed,{masterKey:master+'wrong'}],[f.packed,{expectedSourceId:'b'.repeat(64)}],[editHeader(f.packed,value=>value.receipt.mac='0'.repeat(64)),{}],[editHeader(f.packed,value=>value.snapshot.database.dataHash='0'.repeat(64)),{}]] as const){const result=await decode(bytes,options);await assert.rejects(result.promise,fixed('invalid_receipt'));assert.equal(result.completed,0);assert.equal(result.aborted,1);assert.equal(result.received.length,0);}
});
test('strict metadata rejects arbitrary fields, stale artifacts and malformed framing',async()=>{
  const f=await fixture;for(const bytes of [editHeader(f.packed,value=>value.path='/private'),editHeader(f.packed,value=>value.snapshot.createdAt='2000-01-01T00:00:00.000Z'),editHeader(f.packed,value=>value.snapshot.archive.bytes=-1)]){const result=await decode(bytes);await assert.rejects(result.promise,fixed('invalid_metadata'));assert.equal(result.completed,0);}
  const magic=Buffer.from(f.packed);magic[0]^=1;await assert.rejects((await decode(magic)).promise,fixed('invalid_format'));const oversized=Buffer.from(f.packed);oversized.writeUInt32BE(32769,8);await assert.rejects((await decode(oversized)).promise,fixed('limit_exceeded'));
});
test('truncation, trailing bytes and ciphertext changes cannot publish provisional output',async()=>{
  const f=await fixture,changed=Buffer.from(f.packed);changed[changed.length-1]^=1;for(const [bytes,code] of [[f.packed.subarray(0,-1),'length_mismatch'],[Buffer.concat([f.packed,Buffer.from('extra')]),'length_mismatch'],[changed,'cipher_hash_mismatch']] as const){const result=await decode(bytes);await assert.rejects(result.promise,fixed(code));assert.equal(result.completed,0);assert.equal(result.aborted,1);assert.equal(result.received.length,0);}
});
test('writer withholds its final source chunk until upstream EOF and ciphertext validation',async()=>{
  const f=await fixture,changed=Buffer.from(f.source);changed[changed.length-1]^=1;const emitted:Buffer[]=[];await assert.rejects(async()=>{for await(const bytes of createFinalSourcePackage({source:parts(changed,64),masterKey:master,expectedSourceId:sourceId,receipt:f.receipt,snapshot:f.snapshot}))emitted.push(Buffer.from(bytes));},fixed('cipher_hash_mismatch'));assert.ok(Buffer.concat(emitted).length<f.packed.length);
});
test('sink failures and cancellation abort only provisional encrypted output',async()=>{
  const f=await fixture,failed=await decode(f.packed,{failWrite:true});await assert.rejects(failed.promise,fixed('sink_failed'));assert.equal(failed.aborted,1);assert.equal(failed.completed,0);
  const controller=new AbortController();controller.abort();const cancelled=await decode(f.packed,{signal:controller.signal});await assert.rejects(cancelled.promise,fixed('cancelled'));assert.equal(cancelled.aborted,1);assert.equal(cancelled.completed,0);
});
test('completed authenticated publication remains complete when cancellation arrives inside completion',async()=>{const f=await fixture,controller=new AbortController(),decoded=await decode(f.packed,{signal:controller.signal,async complete(){controller.abort();}});await decoded.promise;assert.equal(decoded.completed,1);assert.equal(decoded.aborted,0);assert.deepEqual(Buffer.concat(decoded.received),f.source);});
