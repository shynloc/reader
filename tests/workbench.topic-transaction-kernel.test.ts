import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {generateKeyPairSync,verify} from 'node:crypto';
import {spawn} from 'node:child_process';
import {applyProjectedTopicRowsInTransaction,productionTopicWriteSigningBytes,requireTopicReconciledAfter,type TopicExecutionIntentDraft} from '../src/lib/workbench/production-topic-execution';
import {createTopicTransitionPending,classifyTopicTransition} from '../src/lib/workbench/production-topic-transition';
import {privateReleaseFingerprint} from '../src/lib/workbench/private-release-authority';
import type {TopicTransition} from '../src/lib/workbench/production-topic-projection';
import type {SourceSnapshotTable} from '../src/lib/workbench/source-snapshot';

const definitions=[['id','int4',false],['name','text',false],['slug','text',false],['description','text',false],['query_hints','text',false],['enabled','bool',false],['sort_order','int4',false],['created_at','timestamptz',false],['deleted_at','timestamptz',true],['collection_interval_days','int4',false]] as const;
const table={name:'topics',primaryKey:['id'],columnSha256:'0'.repeat(64),columns:definitions.map(([name,type,nullable])=>({name,type,nullable}))} as SourceSnapshotTable;
const old=['1','AI','ai','old','agent','true','0','2026-10-28 00:00:00+00',null,'1'];
const updated=['1','AI','ai','new','agent','true','0','2026-10-28 00:00:00+00',null,'1'];
const added=['2','News','news','new topic','','true','1','2026-10-28 00:00:00+00',null,'1'];
function transition():TopicTransition{return {format:'reader-topic-transition/1',sourcePlanSha256:'1'.repeat(64),beforePublicSha256:'1'.repeat(64),afterPublicSha256:'2'.repeat(64),beforePublicRowsSha256:'1'.repeat(64),afterPublicRowsSha256:'2'.repeat(64),otherPublicTablesSha256:'3'.repeat(64),otherSequencesSha256:'4'.repeat(64),beforeTopicsSha256:'1'.repeat(64),afterTopicsSha256:'2'.repeat(64),sequenceBefore:{lastValue:'1',isCalled:true},sequenceAfter:{lastValue:'2',isCalled:true},sequenceChangeNonTransactional:true,mutations:[{slug:'ai',id:'1',action:'update',before:old,after:updated},{slug:'news',id:'2',action:'insert',before:null,after:added}]};}
async function fixture(){
 const db=new PGlite();await db.waitReady;
 await db.exec("CREATE TABLE topics(id SERIAL PRIMARY KEY,name text NOT NULL,slug text NOT NULL UNIQUE,description text NOT NULL,query_hints text NOT NULL,enabled boolean NOT NULL,sort_order int NOT NULL,created_at timestamptz NOT NULL,deleted_at timestamptz,collection_interval_days int NOT NULL); INSERT INTO topics VALUES (1,'AI','ai','old','agent',true,0,'2026-10-28T00:00:00Z',NULL,1); SELECT setval('topics_id_seq',1,true);");
 return db;
}
async function begin(db:PGlite){await db.exec("BEGIN ISOLATION LEVEL SERIALIZABLE; SET LOCAL TIME ZONE 'UTC'; SET LOCAL DateStyle='ISO,YMD'; SET LOCAL extra_float_digits=3;");}
function query(db:PGlite){return {async query(sql:string,params?:unknown[]){const result=await db.query(sql,params);return {rows:result.rows as Record<string,unknown>[]};}};}

test('topic kernel updates exact preimage and inserts without committing or advancing sequence',async()=>{
 const db=await fixture();try{await begin(db);const t=transition(),tx=query(db);let guards=0;
  const result=await applyProjectedTopicRowsInTransaction({tx,table,transition:t,expectedTransitionSha256:privateReleaseFingerprint(t),guard:async()=>{guards++;}});
  assert.deepEqual(result,{rows:2,sequenceChanged:false,commitAttempted:false});assert.ok(guards>=5);
  const rows=await db.query('SELECT id,slug,description FROM topics ORDER BY id');assert.deepEqual(rows.rows,[{id:1,slug:'ai',description:'new'},{id:2,slug:'news',description:'new topic'}]);
  const seq=await db.query('SELECT last_value::text AS last_value,is_called FROM topics_id_seq');assert.deepEqual(seq.rows,[{last_value:'1',is_called:true}]);
  await db.exec('ROLLBACK');assert.equal((await db.query('SELECT id FROM topics')).rows.length,1);
 }finally{await db.close();}
});

test('changed preimage refuses the projected transaction',async()=>{
 const db=await fixture();try{await db.exec("UPDATE topics SET description='changed' WHERE id=1");await begin(db);const t=transition();
  await assert.rejects(applyProjectedTopicRowsInTransaction({tx:query(db),table,transition:t,expectedTransitionSha256:privateReleaseFingerprint(t),guard:async()=>{}}));
  await db.exec('ROLLBACK');assert.deepEqual((await db.query('SELECT id,description FROM topics')).rows,[{id:1,description:'changed'}]);
 }finally{await db.close();}
});

test('joint write review binds both persisted records and uses its own signature domain',()=>{
 const value={format:'reader-production-topic-write-review/1',operationId:'12345678-1234-1234-1234-123456789abc',bindingFingerprint:'1'.repeat(64),leaseSha256:'2'.repeat(64),executionSha256:'3'.repeat(64),placementIntentSha256:'4'.repeat(64),issuedAt:'2026-10-30T00:00:00.000Z',expiresAt:'2026-10-30T00:10:00.000Z',nonce:'5'.repeat(64)};
 const signed=productionTopicWriteSigningBytes(value);assert.ok(signed.toString('utf8').startsWith('reader-workbench:production-topic-write-review:v1\0'));
 assert.notDeepEqual(signed,productionTopicWriteSigningBytes({...value,placementIntentSha256:'6'.repeat(64)}));
 assert.throws(()=>productionTopicWriteSigningBytes({...value,expiresAt:'2026-10-30T01:00:00.000Z'}));
 assert.throws(()=>productionTopicWriteSigningBytes({...value,extra:true}));
});

test('offline signer responds to a challenge using two distinct inherited keys',async()=>{
 const owner=generateKeyPairSync('ed25519'),host=generateKeyPairSync('ed25519');
 const challenge={format:'reader-production-topic-write-challenge/1',operationId:'12345678-1234-1234-1234-123456789abc',bindingFingerprint:'1'.repeat(64),leaseSha256:'2'.repeat(64),executionSha256:'3'.repeat(64),placementIntentSha256:'4'.repeat(64),expiresNoLaterThan:new Date(Date.now()+5*60_000).toISOString()};
 const run=async(mode:string,value:unknown,key?:Buffer)=>{const child=spawn(process.execPath,['--import','tsx','scripts/sign-topic-write-review.ts',mode],{stdio:['pipe','pipe','pipe','pipe'],windowsHide:true});
  let out='',err='';child.stdout!.setEncoding('utf8').on('data',chunk=>{out+=chunk;});child.stderr!.setEncoding('utf8').on('data',chunk=>{err+=chunk;});child.stdin!.end(JSON.stringify(value)+'\n');(child.stdio[3] as NodeJS.WritableStream).end(key??Buffer.alloc(0));
  const code=await new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});assert.equal(code,0,err);return JSON.parse(out);};
 const review=await run('--prepare',challenge),ownerSignature=(await run('--sign',review,owner.privateKey.export({type:'pkcs8',format:'der'}))).signature,hostSignature=(await run('--sign',review,host.privateKey.export({type:'pkcs8',format:'der'}))).signature,bytes=productionTopicWriteSigningBytes(review);assert.equal(review.placementIntentSha256,challenge.placementIntentSha256);
 assert.ok(verify(null,bytes,owner.publicKey,Buffer.from(ownerSignature,'base64url')));assert.ok(verify(null,bytes,host.publicKey,Buffer.from(hostSignature,'base64url')));
});

test('recovery separates row commit from a possibly completed sequence advance',()=>{
 const t=transition(),pending=createTopicTransitionPending({operationId:'12345678-1234-1234-1234-123456789abc',sourceFingerprint:'a'.repeat(64),stableTargetFingerprint:'b'.repeat(64),approvedRestorePlanSha256:'c'.repeat(64),transition:t});
 const observed={publicRowsSha256:t.afterPublicRowsSha256,otherPublicTablesSha256:t.otherPublicTablesSha256,otherSequencesSha256:t.otherSequencesSha256,sequence:t.sequenceBefore};
 assert.equal(classifyTopicTransition(pending,observed).status,'database-only');
 assert.equal(classifyTopicTransition(pending,{...observed,sequence:t.sequenceAfter}).status,'applied');
 assert.equal(classifyTopicTransition(pending,{...observed,sequence:{lastValue:'3',isCalled:true}}).status,'diverged');
});

test('topic reconciliation requires complete database, media and durable sequence after-state',()=>{
 const pending='9'.repeat(64),intent={format:'reader-production-topic-execution-intent/1',databaseAfterSha256:'1'.repeat(64),targetSchemaSha256:'2'.repeat(64),mediaAfterSha256:'3'.repeat(64),topic:{afterPublicSha256:'4'.repeat(64),sequenceChangeNonTransactional:true}} as unknown as TopicExecutionIntentDraft;
 const review={status:'observed-after',topicCommitPendingSha256:pending,sequenceEvidence:{status:'after-observed',doneSha256:'5'.repeat(64)}};
 const inventory={stagePresent:false,databaseSha256:intent.databaseAfterSha256,schemaSha256:intent.targetSchemaSha256,protectedPublicSha256:intent.topic.afterPublicSha256,sequenceStateSha256:'6'.repeat(64),mediaSha256:intent.mediaAfterSha256};
 assert.equal(requireTopicReconciledAfter(intent,review,inventory,pending),true);
 assert.throws(()=>requireTopicReconciledAfter(intent,{...review,sequenceEvidence:{status:'intent-unresolved',doneSha256:null}},inventory,pending));
 assert.throws(()=>requireTopicReconciledAfter(intent,review,{...inventory,mediaSha256:'7'.repeat(64)},pending));
 assert.throws(()=>requireTopicReconciledAfter(intent,review,{...inventory,protectedPublicSha256:'8'.repeat(64)},pending));
 assert.throws(()=>requireTopicReconciledAfter(intent,review,{...inventory,stagePresent:true},pending));
});

test('sequence updates survive transaction rollback in the isolated database',async()=>{
 const db=await fixture();try{await db.exec("BEGIN; SELECT setval('topics_id_seq',2,true); ROLLBACK;");
  assert.deepEqual((await db.query('SELECT last_value::text AS last_value,is_called FROM topics_id_seq')).rows,[{last_value:'2',is_called:true}]);
 }finally{await db.close();}
});
