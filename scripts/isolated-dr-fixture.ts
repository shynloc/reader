/** Internal child of verify-isolated-dr.mjs. There is deliberately no real-data import mode. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {join,resolve,sep} from 'node:path';
import {assertFixtureRoot} from './verify-isolated-dr.mjs';
import {seedNativeDraftRecoveryFixture,verifyNativeDraftRecoveryFixture} from './dr-native-fixture';
import sharp from 'sharp';
import {query} from '../src/lib/db';
import {ensureWorkbenchSchema} from '../src/lib/workbench/schema';
import {hashPassword,verifyPassword,getCurrentUser,requireActor} from '../src/lib/workbench/auth';
import {createRecord,getRecord,getRecordSecrets,updateRecord} from '../src/lib/workbench/records';
import {storeUploadedAsset,readAsset} from '../src/lib/workbench/assets';
import {getExecutionPolicy,reserveExecution,finishExecution} from '../src/lib/workbench/execution-policy';
import {syncReaderDatabase} from '../src/lib/workbench/reader-sync';
import type {Actor} from '../src/lib/workbench/types';

const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const owner:Actor={id:'dr-fixture-owner',name:'Isolated DR fixture owner',type:'owner',scopes:['*']};
async function guard(){
  assert.ok(!process.env.LOCAL_PGLITE_PATH,'A real local PostgreSQL fixture is required.');
  const root=process.env.DR_FIXTURE_ROOT||'',url=new URL(process.env.DATABASE_URL||'');
  assert.ok(root);const actual=await assertFixtureRoot(root);
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.username,'reader_dr_fixture');assert.ok(['/reader_dr_source','/reader_dr_restore'].includes(url.pathname));
  const media=resolve(process.env.WB_MEDIA_DIR||'');assert.ok(media.startsWith(actual+sep));
  for(const key of ['WB_MASTER_KEY','DR_FIXTURE_SECRET','DR_FIXTURE_PASSWORD','DR_FIXTURE_SESSION','DR_FIXTURE_AGENT'])assert.ok((process.env[key]||'').length>=32,key+' fixture value missing');
  const version=Number((await query("SELECT current_setting('server_version_num') AS version")).rows[0].version);assert.ok(version>=160000&&version<170000);
}
async function seed(){
  await ensureWorkbenchSchema();
  await query('INSERT INTO wb_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)',[owner.id,'dr-fixture@example.invalid',owner.name,await hashPassword(process.env.DR_FIXTURE_PASSWORD!)]);
  await query("INSERT INTO wb_sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '1 day')",[digest(process.env.DR_FIXTURE_SESSION!),owner.id]);
  await query('INSERT INTO wb_agents(id,name,token_hash,scopes) VALUES($1,$2,$3,$4::jsonb)',['dr-fixture-agent','Isolated read-only fixture',digest(process.env.DR_FIXTURE_AGENT!),JSON.stringify(['articles:read'])]);
  const topic=(await query("INSERT INTO topics(name,slug,description) VALUES('Isolated DR fixture','dr-fixture','Synthetic backup test only') RETURNING id")).rows[0];
  const edition=(await query("INSERT INTO digests(topic_id,digest_date,headline,status) VALUES($1,'2026-01-01','Isolated DR fixture edition','ready') RETURNING id",[topic.id])).rows[0];
  await query("INSERT INTO digest_items(digest_id,title,summary,source_url,original_excerpt) VALUES($1,'Synthetic DR fixture item','Fixture source material','https://example.invalid/dr-fixture','Fixture original excerpt')",[edition.id]);
  await query("INSERT INTO generation_runs(status,digest_date,message) VALUES('success','2026-01-01','Isolated DR fixture only')");
  const sync=await syncReaderDatabase(owner,{force:true});assert.equal(sync.created,1);assert.ok(['healthy','catching_up'].includes(sync.status));
  const article=(await query("SELECT id,revision FROM wb_records WHERE kind='articles' AND data->>'topicSlug'='dr-fixture'")).rows[0];await updateRecord('articles',article.id,{read:true,starred:true,later:true},article.revision,owner);
  const connector=await createRecord('connectors',{name:'Isolated DR fixture connector',baseUrl:'http://127.0.0.1:1',transport:'http',enabled:false,apiKey:process.env.DR_FIXTURE_SECRET!},owner,{id:'dr-fixture-connector'});
  const account=await createRecord('accounts',{name:'Isolated DR fixture account',platform:'wordpress',connectorId:connector.id},owner,{id:'dr-fixture-account'});
  let project=await createRecord('projects',{title:'Isolated DR fixture project',body:'First fixture revision',accountIds:[account.id],articleIds:[article.id]},owner,{id:'dr-fixture-project',idempotencyKey:'dr-fixture-project-create'});
  project=await updateRecord('projects',project.id,{body:'Second fixture revision'},project.revision,owner);
  const variant=await createRecord('variants',{title:'Isolated DR fixture variant',body:'Fixture body',platform:'wordpress',projectId:project.id,accountId:account.id},owner,{id:'dr-fixture-variant'});
  const image=await sharp({create:{width:2,height:2,channels:4,background:{r:0,g:47,b:167,alpha:1}}}).png().toBuffer();
  const asset=await storeUploadedAsset(new Request('http://localhost/api/workbench/assets',{method:'POST',headers:{'Content-Type':'image/png','X-File-Name':'dr-fixture.png'},body:new Uint8Array(image)}),owner);
  await updateRecord('variants',variant.id,{body:'Fixture body with original ![fixture]('+asset.data.url+')',mediaAssets:[{assetId:asset.id}]},variant.revision,owner);
  // A queued synthetic task proves that a raw DB dump preserves execution flags until explicitly quarantined.
  // Never passed to executePublicationTask, worker, a connector or a platform.
  await createRecord('tasks',{type:'publish',title:'DO NOT EXECUTE: isolated DR fixture',status:'queued',action:'publish',variantId:variant.id,accountId:account.id,projectId:project.id,connectorId:connector.id,snapshot:{body:'Frozen fixture evidence'},snapshotHash:digest('Frozen fixture evidence'),executionAuthorized:true},owner,{id:'dr-fixture-publish-task',allowPublicationMutation:true});
  await getExecutionPolicy(owner);const receipt=await reserveExecution(owner,{task:'analysis',resourceId:'dr-fixture',maxTokens:100});await finishExecution(receipt,{status:'succeeded',usage:{total_tokens:5}});
  const nativeDrafts=await seedNativeDraftRecoveryFixture(owner);
  return {readerItems:1,workbenchArticleReadState:true,projectRevisions:2,originalImages:1,encryptedConnector:true,identityFixture:true,executionUsage:true,queuedFixtureTask:true,nativeDrafts};
}
async function snapshot(){
  const tables=(await query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
  const result=[];
  for(const {tablename} of tables){assert.match(tablename,/^[a-zA-Z_][a-zA-Z_0-9]*$/);const rows=(await query('SELECT to_jsonb(t)::text AS value FROM "'+tablename+'" t ORDER BY to_jsonb(t)::text')).rows;result.push({table:tablename,count:rows.length,sha256:digest(JSON.stringify(rows.map(row=>row.value)))});}
  const sequences=[];for(const {sequencename} of (await query("SELECT sequencename FROM pg_sequences WHERE schemaname='public' ORDER BY sequencename")).rows){assert.match(sequencename,/^[a-zA-Z_][a-zA-Z_0-9]*$/);const row=(await query('SELECT last_value::text,is_called FROM "'+sequencename+'"')).rows[0];sequences.push({sequence:sequencename,...row});}
  const constraints=(await query("SELECT c.relname AS relation,x.conname,pg_get_constraintdef(x.oid) AS definition FROM pg_constraint x JOIN pg_class c ON c.oid=x.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY c.relname,x.conname")).rows;
  const indexes=(await query("SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY tablename,indexname")).rows;
  const triggers=(await query("SELECT c.relname AS relation,t.tgname,pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT t.tgisinternal ORDER BY c.relname,t.tgname")).rows;
  return {tables:result,sequences,constraintHash:digest(JSON.stringify(constraints)),indexHash:digest(JSON.stringify(indexes)),triggerHash:digest(JSON.stringify(triggers))};
}
async function verify(){
  const user=(await query('SELECT password_hash FROM wb_users WHERE id=$1',[owner.id])).rows[0];assert.equal(await verifyPassword(process.env.DR_FIXTURE_PASSWORD!,user.password_hash),true);
  const current=await getCurrentUser(new Request('http://localhost',{headers:{Cookie:'reader_wb_session='+process.env.DR_FIXTURE_SESSION}}));assert.equal(current?.id,owner.id);
  const agent=await requireActor(new Request('http://localhost',{headers:{Authorization:'Bearer '+process.env.DR_FIXTURE_AGENT}}));assert.equal(agent.type,'agent');assert.deepEqual(agent.scopes,['articles:read']);
  assert.equal((await getRecordSecrets('connectors','dr-fixture-connector')).apiKey,process.env.DR_FIXTURE_SECRET);
  const asset=(await query("SELECT id,data FROM wb_records WHERE kind='assets' AND data->>'name'='dr-fixture.png'")).rows[0],original=await readAsset(asset.id,owner);assert.equal(digest(original.buffer),asset.data.sha256);
  const article=(await query("SELECT data FROM wb_records WHERE kind='articles' AND data->>'topicSlug'='dr-fixture'")).rows[0].data;assert.equal(article.read,true);assert.equal(article.starred,true);assert.equal(article.later,true);
  assert.equal((await query("SELECT COUNT(*)::int AS count FROM wb_record_versions WHERE record_id='dr-fixture-project'")).rows[0].count,2);
  const nativeDraftRecovery=await verifyNativeDraftRecoveryFixture(owner);
  return {ownerPassword:true,ownerSession:true,agentScopes:true,matchingMasterKey:true,privateOriginalImage:true,readingState:true,revisionHistory:true,nativeDraftRecovery};
}
async function quarantine(){
  const rows=(await query("SELECT id,revision,data FROM wb_records WHERE kind='tasks' AND data->>'type'='publish' AND deleted_at IS NULL")).rows;assert.ok(rows.length);
  for(const row of rows){const snapshotBefore=JSON.stringify(row.data.snapshot);const updated=await updateRecord('tasks',row.id,{executionDisabled:true,executionAuthorized:false,_publicationTrusted:false,drFixtureReview:{reason:'Restored full DB: explicit reauthorization required',previousStatus:row.data.status,previousExecutionAuthorized:row.data.executionAuthorized}},row.revision,owner,{allowPublicationMutation:true});assert.equal(updated.data.executionDisabled,true);assert.equal(updated.data.executionAuthorized,false);assert.equal(JSON.stringify(updated.data.snapshot),snapshotBefore);}
  return {tasksDisabled:rows.length,frozenSnapshotsPreserved:true,workerStarted:false,platformCalled:false};
}
async function main(){
  await guard();const mode=process.argv[2];let value;
  if(mode==='seed')value=await seed();else if(mode==='snapshot')value=await snapshot();else if(mode==='verify')value=await verify();else if(mode==='quarantine')value=await quarantine();else if(mode==='wrong-key'){await assert.rejects(()=>getRecordSecrets('connectors','dr-fixture-connector'),(error:any)=>error.code==='decryption_failed');value={wrongMasterKeyRejected:true};}else throw new Error('Unsupported fixture mode.');
  console.log(JSON.stringify(value));
}
main().catch(error=>{console.error('Isolated fixture verification failed: '+String(error?.code||error?.name||'fixture_error'));process.exitCode=1;}).finally(async()=>{const shared=globalThis as unknown as {readerPool?:import('pg').Pool};await shared.readerPool?.end();delete shared.readerPool;});
