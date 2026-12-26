import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {privateReleaseDDL,preparePrivateReleaseSchema,privateReleaseSourceProfiles,PrivateReleaseSchemaError} from '../src/lib/workbench/private-release-schema';
import {inspectKnownWorkbenchCatalog,type SourceSnapshotQuery} from '../src/lib/workbench/source-snapshot';

const publicTables=['topics','digests','digest_items','generation_runs','page_views','page_dwells'];
const sequences=['topics_id_seq','digests_id_seq','digest_items_id_seq','generation_runs_id_seq','page_views_id_seq','page_dwells_id_seq'];
const queryFor=(db:PGlite):SourceSnapshotQuery=>({query:async(sql,params)=>({rows:(await db.query(sql,params)).rows as Record<string,unknown>[]})});
async function fixture(run:(db:PGlite)=>Promise<void>){const db=new PGlite();await db.waitReady;try{await run(db);}finally{await db.close();}}
const structure=(value:{tables:unknown;sequences:Record<string,unknown>[];schemaObjects:unknown;optionalTablesAbsent:unknown})=>({tables:value.tables,sequences:value.sequences.map(({lastValue,isCalled,...definition})=>definition),schemaObjects:value.schemaObjects,optionalTablesAbsent:value.optionalTablesAbsent});

test('release schema is fixed pure DDL with no seed/default-row calls or application bootstrap',async()=>{
  assert.equal(Object.isFrozen(privateReleaseDDL),true);assert.equal(privateReleaseDDL.length,49);
  const statements:string[]=[];await preparePrivateReleaseSchema({async query(sql,params){assert.equal(params,undefined);statements.push(sql);return {rows:[]};}});
  assert.deepEqual(statements,privateReleaseDDL);
  for(const sql of privateReleaseDDL){assert.match(sql,/^(?:CREATE (?:TABLE|INDEX) IF NOT EXISTS|ALTER TABLE|CREATE OR REPLACE (?:FUNCTION|TRIGGER))\b/);assert.doesNotMatch(sql,/\b(?:setval|nextval|COPY|DO|TRUNCATE)\s*\(/i);if(!sql.startsWith('CREATE OR REPLACE FUNCTION'))assert.doesNotMatch(sql,/\b(?:INSERT|DELETE|UPDATE)\s+(?:INTO|FROM|[a-z_]+\s+SET)\b/i);}
  assert.equal((globalThis as Record<string,unknown>).readerPool,undefined);assert.equal((globalThis as Record<string,unknown>).readerEmbedded,undefined);
});

test('fresh trusted DDL creates the exact known 22-table catalog while every table remains empty',async()=>fixture(async db=>{
  await preparePrivateReleaseSchema(queryFor(db));const catalog=await inspectKnownWorkbenchCatalog(queryFor(db));assert.equal(catalog.tables.length,22);assert.equal(catalog.sequences.length,6);
  for(const table of catalog.tables)assert.equal((await db.query<{count:string}>('SELECT COUNT(*)::text AS count FROM '+table.name)).rows[0].count,'0');
  for(const name of sequences)assert.deepEqual((await db.query('SELECT last_value::text AS last,is_called FROM '+name)).rows,[{last:'1',is_called:false}]);
}));

test('preparing existing Reader preserves all six public tables, six sequence states and custom topic fields exactly',async()=>fixture(async db=>{
  // Simulate a populated Reader before any workbench trigger or lazy feature exists.
  for(const sql of privateReleaseDDL.slice(0,18))await db.query(sql);
  await db.query("INSERT INTO topics(id,name,slug,description,query_hints,enabled,sort_order,created_at,deleted_at,collection_interval_days) VALUES(17,'Owner custom','retained','Original description','actual hints',FALSE,-7,'2026-01-01T00:00:00Z','2026-01-02T00:00:00Z',12)");
  await db.query("INSERT INTO digests(id,topic_id,digest_date,headline,overview,status,generated_at,meta,notified_at) VALUES(21,17,'2026-01-03','Original headline','Original overview','ready','2026-01-03T01:02:03.123456Z','{\"n\":900719925474099312345}'::jsonb,'2026-01-03T02:00:00Z')");
  await db.query("INSERT INTO digest_items(id,digest_id,title,source_url,score,engagement) VALUES(32,21,'Original item','https://example.invalid/fixture',9.25,'{\"n\":900719925474099312345}'::jsonb)");
  await db.query("INSERT INTO generation_runs(id,status,message,stats) VALUES(43,'completed','Real Reader fixture','{\"n\":900719925474099312345}'::jsonb)");
  await db.query("INSERT INTO page_views(id,session_id,path) VALUES(9007199254740993,'retained session','/daily')");
  await db.query("INSERT INTO page_dwells(id,session_id,path,duration_ms) VALUES(9007199254740994,'retained session','/daily',12345)");
  for(const [index,name]of sequences.entries())await db.query('SELECT setval($1::regclass,$2::bigint,$3::bool)',['public.'+name,index>=4?'900719925474099312':String(1000+index),index%2===0]);
  async function inventory(){const tables=[];for(const name of publicTables){const columns=(await db.query<{column_name:string}>('SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position',['public',name])).rows.map(row=>row.column_name);tables.push({name,columns,rows:(await db.query('SELECT '+columns.map(column=>column+'::text AS '+column).join(',')+' FROM '+name+' ORDER BY id')).rows});}const sequence=[];for(const name of sequences)sequence.push({name,...(await db.query<{last:string;is_called:boolean}>('SELECT last_value::text AS last,is_called FROM '+name)).rows[0]});return {tables,sequence};}
  const before=await inventory();await preparePrivateReleaseSchema(queryFor(db));const after=await inventory();assert.deepEqual(after,before);
  for(const name of ['wb_execution_policy','wb_reader_sync_state','wb_reader_sync_queue'])assert.equal((await db.query<{count:string}>('SELECT count(*)::text AS count FROM '+name)).rows[0].count,'0');
  await preparePrivateReleaseSchema(queryFor(db));assert.deepEqual(await inventory(),before);
  assert.equal((await inspectKnownWorkbenchCatalog(queryFor(db))).tables.length,22);
}));

test('freshly generated PGlite 21/22 catalog profiles match the embedded independent trusted data',async()=>fixture(async db=>{
  assert.equal(privateReleaseSourceProfiles.length,2);assert.equal(Object.isFrozen(privateReleaseSourceProfiles),true);
  await preparePrivateReleaseSchema(queryFor(db));const full=await inspectKnownWorkbenchCatalog(queryFor(db)),profile22=privateReleaseSourceProfiles.find(profile=>profile.tables.length===22)!;
  assert.equal(profile22.serverVersion,full.serverVersion);assert.equal(profile22.schemaSha256,full.schemaSha256);assert.deepEqual(structure(profile22 as unknown as Parameters<typeof structure>[0]),structure(full as unknown as Parameters<typeof structure>[0]));
  await db.query('DROP TABLE wb_publication_draft_state');const partial=await inspectKnownWorkbenchCatalog(queryFor(db)),profile21=privateReleaseSourceProfiles.find(profile=>profile.tables.length===21)!;
  assert.equal(profile21.serverVersion,partial.serverVersion);assert.equal(profile21.schemaSha256,partial.schemaSha256);assert.deepEqual(structure(profile21 as unknown as Parameters<typeof structure>[0]),structure(partial as unknown as Parameters<typeof structure>[0]));
  for(const profile of privateReleaseSourceProfiles){assert.equal(Object.isFrozen(profile),true);assert.equal(Object.isFrozen(profile.tables),true);assert.equal(profile.schemaSha256,createHash('sha256').update(JSON.stringify(structure(profile as unknown as Parameters<typeof structure>[0]))).digest('hex'));assert.throws(()=>{(profile.tables as unknown[]).push({});});}
}));

test('schema errors are sanitized and caller transaction rollback leaves the existing public database intact',async()=>fixture(async db=>{
  for(const sql of privateReleaseDDL.slice(0,18))await db.query(sql);await db.query("INSERT INTO topics(id,name,slug) VALUES(7,'Preserve me','keep')");
  let calls=0;await assert.rejects(db.transaction(async tx=>preparePrivateReleaseSchema({async query(sql){if(++calls===26)throw Error('postgres://private:secret@production/root PRIVATE_SCHEMA_SECRET');return {rows:(await tx.query(sql)).rows as Record<string,unknown>[]};}})),error=>{assert.ok(error instanceof PrivateReleaseSchemaError);assert.equal(error.code,'release_schema_failed');assert.equal(Object.hasOwn(error,'cause'),false);assert.doesNotMatch(String(error)+JSON.stringify(error),/PRIVATE_SCHEMA_SECRET|postgres:|private:secret/);return true;});
  assert.equal(calls,26);assert.equal((await db.query<{name:string}>('SELECT name FROM topics')).rows[0].name,'Preserve me');assert.equal((await db.query<{relation:string|null}>('SELECT to_regclass($1) AS relation',['public.wb_users'])).rows[0].relation,null);
  assert.equal((await db.query<{last:string}>('SELECT last_value::text AS last,is_called FROM topics_id_seq')).rows[0].last,'1');
}));
