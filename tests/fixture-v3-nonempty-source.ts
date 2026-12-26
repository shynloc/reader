import assert from 'node:assert/strict';
import {createCipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,realpath,writeFile,readFile,lstat,rm,readdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,basename} from 'node:path';
import {createServer} from 'node:net';
import {PGlite} from '@electric-sql/pglite';
import pg from 'pg';
import {preparePrivateReleaseSchema,privateReleaseSourceProfiles} from '../src/lib/workbench/private-release-schema';
import {captureSourceSnapshot,type SourceSnapshotDatabase} from '../src/lib/workbench/source-snapshot';
import {createSourceSnapshotArchiveWriter} from '../src/lib/workbench/source-snapshot-archive';
import {createFinalSourcePackage} from '../src/lib/workbench/final-source-package';
import {verifyPrivateMigrationPacket,getVerifiedPrivateMigrationPacket} from '../src/lib/workbench/private-migration-packet';
import {createFreezeStore} from '../src/lib/workbench/freeze-store';
import {privateMigrationReaderSource,restorePrivateMigration,restorePrivateMigrationReleaseCore,PRIVATE_MIGRATION_TABLES} from '../src/lib/workbench/private-migration-restore';
import {readerContextFingerprint,CANONICAL_READER_SOURCE,type TrustedReaderBaseline} from '../src/lib/workbench/private-migration-reader';
import {verifyPrivateReleaseSource,createPrivateReleaseTarget,preflightPrivateReleaseSourceMedia,privateReleaseFingerprint,getPrivateReleaseSource,inspectPrivateReleaseTargetIdentity,mintPrivateReleaseCorePermit,PrivateReleaseAuthorityError,type PrivateReleaseSourceReview,type PrivateReleaseTargetIdentity,type VerifiedPrivateReleaseSource,type VerifiedPrivateReleaseTarget} from '../src/lib/workbench/private-release-authority';
import {preflightPrivateMigrationRelease,releasePrivateMigration,preparePrivateMigrationRelease,reconcilePrivateMigrationRelease,validatePrivateReleaseReview,runPrivateMigrationReleaseCommand} from '../src/lib/workbench/private-migration-release';

const run=promisify(execFile),hash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex'),at='2026-10-28T08:43:41.123456Z';
const master='fixture-release-master-'+randomBytes(32).toString('hex'),owner='release-fixture-owner',agent='release-fixture-agent';
const scopes=['articles','sources','topics','projects','variants','accounts','metrics','tasks'].flatMap(kind=>[kind+':read',kind+':write']);
const adapter=(db:PGlite):SourceSnapshotDatabase=>({transaction:callback=>db.transaction(tx=>callback({query:async(sql,params)=>({rows:(await tx.query(sql,params)).rows as Record<string,unknown>[]})}))});
async function publicRows(query:(sql:string,params?:unknown[])=>Promise<unknown>,target=false){
  const topic=target?'50':'1',digest=target?'90':'1',item=target?'700':'1';
  await query("INSERT INTO topics(id,name,slug,description,query_hints,enabled,sort_order,created_at,deleted_at,collection_interval_days) VALUES($1,'Fixture AI','ai','','',TRUE,0,$2,NULL,1)",[topic,at]);
  await query("INSERT INTO digests(id,topic_id,digest_date,headline,overview,status,generated_at,meta,notified_at) VALUES($1,$2,'2026-10-28','Fixture headline','','ready',$3,'{}',NULL)",[digest,topic,at]);
  await query("INSERT INTO digest_items(id,digest_id,kind,item_group,title,summary,why_matters,source_url,author,published_at,engagement,score,original_excerpt,sort_order) VALUES($1,$2,'news','quality','Fixture news','Fixture summary','Fixture reason','https://example.test/fixture-news','Fixture',$3,'{}',1.25,'',0)",[item,digest,at]);
  await query("INSERT INTO generation_runs(id,status,started_at,finished_at,digest_date,message,stats) VALUES(1,'completed',$1,$1,'2026-10-28',$2,'{}')",[at,target?'target public history':'source archive']);
  await query("INSERT INTO page_views(id,session_id,path,created_at) VALUES(1,'fixture','/daily',$1)",[at]);await query("INSERT INTO page_dwells(id,session_id,path,duration_ms,created_at) VALUES(1,'fixture','/daily',1000,$1)",[at]);
  for(const [index,name]of ['topics_id_seq','digests_id_seq','digest_items_id_seq','generation_runs_id_seq','page_views_id_seq','page_dwells_id_seq'].entries())await query('SELECT setval($1::regclass,$2::bigint,true)',['public.'+name,index===4?'900719925474099312':String(1000+index)]);
}
async function bytes(buffer:Uint8Array){return (async function*(){for(let offset=0;offset<buffer.length;offset+=65536)yield buffer.subarray(offset,offset+65536);})();}
async function sourceFixture(root:string,withMedia=false){
  const db=new PGlite();await db.waitReady;let closed=false;
  try{
    await db.transaction(tx=>preparePrivateReleaseSchema({query:async(sql,params)=>({rows:(await tx.query(sql,params)).rows as Record<string,unknown>[]})}));await db.exec('DROP TABLE wb_publication_draft_state');await publicRows((sql,params)=>db.query(sql,params));
    await db.query('INSERT INTO wb_users(id,email,name,password_hash,created_at) VALUES($1,$2,$3,$4,$5)',[owner,'release-fixture@example.test','Fixture Owner','fixture-password-hash-to-preserve',at]);
    await db.query('INSERT INTO wb_sessions(token_hash,user_id,expires_at,created_at) VALUES($1,$2,$3,$4)',[hash('fixture-cookie'),owner,'2050-01-01',at]);await db.query('INSERT INTO wb_agents(id,name,token_hash,scopes,created_at) VALUES($1,$2,$3,$4::jsonb,$5)',[agent,'Fixture Hermes',hash('fixture-token'),JSON.stringify(scopes),at]);
    for(const [id,kind,data,revision]of [['release-article','articles',{title:'Fixture news',body:'PRIVATE_RELEASE_FIXTURE_BODY'},1],['release-project','projects',{title:'Fixture project',body:'PRIVATE_RELEASE_FIXTURE_BODY'},2],['release-model','models',{name:'Fixture inactive model',enabled:false},1]] as const)await db.query('INSERT INTO wb_records(id,kind,data,revision,created_at,updated_at) VALUES($1,$2,$3::jsonb,$4,$5,$5)',[id,kind,JSON.stringify(data),revision,at]);
    for(let revision=1;revision<=2;revision++)await db.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id,created_at) VALUES($1,$2,$3::jsonb,$4,$5)',['release-project',revision,JSON.stringify({body:'PRIVATE_RELEASE_FIXTURE_HISTORY_'+revision}),owner,at]);
    for(const role of ['reader-digest','content-ops','x-ops']){await db.query('INSERT INTO wb_records(id,kind,data,created_at,updated_at) VALUES($1,$2,$3::jsonb,$4,$4)',['report-'+role,'tasks',JSON.stringify({title:'Fixture report',type:'agent-run',role,captureMode:'historical',status:'completed'}),at]);await db.query('INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint,result,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',[agent,'task.report',role,hash(role),'{}',at]);await db.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,created_at) VALUES($1,$2,$3,$4,$5,$6)',['audit-'+role,agent,'agent','Fixture Hermes','task.report',at]);}
    const iv=randomBytes(12),key=createHash('sha256').update(master).digest(),cipher=createCipheriv('aes-256-gcm',key,iv),secret=Buffer.concat([cipher.update(JSON.stringify({apiKey:'PRIVATE_RELEASE_FIXTURE_KEY'})),cipher.final()]);key.fill(0);await db.query('INSERT INTO wb_record_secrets(record_id,encrypted,names,updated_at) VALUES($1,$2,$3::jsonb,$4)',['release-model',['v1',iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),secret.toString('base64url')].join('.'),'["apiKey"]',at]);
    await db.query("INSERT INTO wb_reader_item_map(source_id,legacy_item_id,article_id,local_item_id,topic_slug,digest_date,created_at) VALUES($1,700,'release-article',1,'ai','2026-10-28',$2)",[CANONICAL_READER_SOURCE,at]);
    const mediaRoot=join(root,'source-media-'+randomBytes(4).toString('hex'));await mkdir(mediaRoot,{mode:0o700});assert.equal((await preflightPrivateReleaseSourceMedia({database:adapter(db),mediaRoot})).media,'verified-empty');
    const image=Buffer.from('fixture-media-bytes'),storageKey=randomUUID()+'.png',assetId='asset-'+storageKey.slice(0,-4);
    if(withMedia){await db.query('INSERT INTO wb_records(id,kind,data) VALUES($1,$2,$3::jsonb)',[assetId,'assets',JSON.stringify({storageKey,size:image.length,sha256:hash(image)})]);await assert.rejects(preflightPrivateReleaseSourceMedia({database:adapter(db),mediaRoot}),error=>error instanceof PrivateReleaseAuthorityError&&error.code==='zero_media_required');}
    const sourceIdentity={sourceId:hash('new-synthetic-source-'+randomUUID()),bootId:randomUUID(),instanceId:randomUUID()},jobId=randomUUID(),store=await createFreezeStore({privateRoot:join(root,'freeze-'+jobId),masterKey:master,source:sourceIdentity});await store.beginIntent({jobId,startedAt:new Date().toISOString()});await store.persistStage({jobId,stage:'draining',at:new Date().toISOString()});const drainedAt=new Date().toISOString();await store.persistStage({jobId,stage:'snapshotting',at:new Date().toISOString()});
    const id=randomUUID(),frames:Record<string,unknown>[]=[{type:'capture-context',format:'reader-private-source-artifact/1',id,ownerId:owner,namespace:hash('fixture-namespace'),mode:'rehearsal',cutoverFrozen:false}];let file:Record<string,unknown>|undefined;
    const database=await captureSourceSnapshot({database:adapter(db),sink:{async write(frame){frames.push(frame);},async complete(){},async abort(){}},withinSnapshot:async()=>{if(withMedia){file={storageKey,assetIds:[assetId],archivedAssetIds:[],association:'referenced',requiresReview:false,size:image.length,sha256:hash(image),copyReceiptVerified:true};frames.push({type:'media-file',storageKey,assetIds:[assetId],archivedAssetIds:[],association:'referenced',requiresReview:false,size:image.length,expectedSha256:hash(image)},{type:'media-chunk',storageKey,index:0,base64:image.toString('base64')},{type:'media-file-end',storageKey,size:image.length,sha256:hash(image),chunks:1});}}});
    const media={version:1,kind:'reader-workbench-source-media',complete:true,cutoverFrozen:false,consistency:'asset-snapshot-and-stable-directory-inventory',integrity:'source-and-sink-receipt',assetReferences:withMedia?1:0,archivedAssetReferences:0,referencedFiles:withMedia?1:0,unreferencedFiles:0,fileCount:withMedia?1:0,totalBytes:withMedia?image.length:0,inventorySha256:hash(JSON.stringify(file?[file]:[]))};frames.push({type:'archive-manifest',format:'reader-private-source-artifact/1',complete:true,mode:'rehearsal',cutoverFrozen:false,sourceMediaInitialized:false,database,media});
    const chunks:Buffer[]=[],writer=await createSourceSnapshotArchiveWriter({id,masterKey:master,sink:{async write(value){chunks.push(Buffer.from(value));},async abort(){}}});for(const frame of frames)await writer.write(frame);const sealed=await writer.finish(),archive=Buffer.concat(chunks),snapshot={id,createdAt:sealed.header.createdAt,mode:'rehearsal' as const,cutoverFrozen:false as const,sourceMediaInitialized:false,database:{tables:database.tables.length,rows:database.totalRows,schemaHash:database.schemaSha256,dataHash:database.dataSha256},media:{files:withMedia?1:0,bytes:withMedia?image.length:0,referenced:withMedia?1:0,unreferenced:0},archive:{bytes:archive.length,cipherHash:hash(archive),plainHash:sealed.plaintextSha256,frames:sealed.frames},downloadUrl:'/api/workbench/source-snapshots?id='+id};
    await store.persistStage({jobId,stage:'closing',at:new Date().toISOString()});const receipt=await store.finish({jobId,snapshot:{artifactId:id,cipherSha256:hash(archive),plaintextSha256:sealed.plaintextSha256,databaseSha256:database.dataSha256,schemaSha256:database.schemaSha256},drained:{drainedAt,counts:{operations:0,database:0,worker:0,media:0}},async close(){await db.close();closed=true;}});assert.equal(closed,true);
    const outer:Buffer[]=[];for await(const chunk of createFinalSourcePackage({source:await bytes(archive),masterKey:master,expectedSourceId:sourceIdentity.sourceId,receipt,snapshot}))outer.push(Buffer.from(chunk));
    const expected:PrivateReleaseSourceReview={...sourceIdentity,jobId,receiptSha256:privateReleaseFingerprint(receipt),artifactId:id,cipherSha256:hash(archive),plaintextSha256:sealed.plaintextSha256,databaseSha256:database.dataSha256,schemaSha256:database.schemaSha256};
    const packet=await verifyPrivateMigrationPacket({source:await bytes(archive),masterKey:master,trustedSourceSchemas:privateReleaseSourceProfiles}),reader=privateMigrationReaderSource(packet);assert.equal(reader.topics.length,1);assert.equal(reader.digests.length,1);assert.equal(reader.items.length,1);const context={topics:[{...reader.topics[0],id:'50'}],digests:[{...reader.digests[0],id:'90',topic_id:'50'}],items:[{...reader.items[0],id:'700',digest_id:'90'}]},baseline={verification:{verified:true as const,sourceId:CANONICAL_READER_SOURCE,sha256:readerContextFingerprint(context)},context},mediaFiles=getVerifiedPrivateMigrationPacket(packet).media.files;assert.equal(mediaFiles.length,1);return {package:Buffer.concat(outer),expected,baseline,mediaFiles};
  }finally{if(!closed)await db.close();}
}

/** Synthetic fixture only. The randomly created root is identified before cleanup. */
export async function generateNonemptyMediaFixture(){
 const root=await realpath(await mkdtemp(join(tmpdir(),'reader-v3-media-fixture-'))),nonce=randomBytes(32).toString('hex'),marker=join(root,'.fixture');
 await writeFile(marker,nonce,{flag:'wx',mode:0o600});
 try{const result=await sourceFixture(root,true);return {packageBase64:result.package.toString('base64'),sourceReview:result.expected,masterKey:master,baseline:result.baseline,mediaFiles:result.mediaFiles};}
 finally{const st=await lstat(root),mark=await readFile(marker,'utf8');if(!st.isDirectory()||st.isSymbolicLink()||mark!==nonce||!basename(root).startsWith('reader-v3-media-fixture-'))throw new Error('fixture cleanup refused');await rm(root,{recursive:true});}
}
