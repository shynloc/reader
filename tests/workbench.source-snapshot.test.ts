import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {statements} from '../src/lib/workbench/schema-sql.mjs';
import {captureSourceSnapshot,SourceSnapshotError,type SourceSnapshotDatabase,type SourceSnapshotFrame,type SourceSnapshotManifest,type SourceSnapshotOptions,type SourceSnapshotQuery,type SourceSnapshotSink} from '../src/lib/workbench/source-snapshot';

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote=(value:string)=>'"'+value.replaceAll('"','""')+'"';
const fixtureMarker='DO_NOT_LEAK_PRIVATE_FIXTURE_ROW_OR_CREDENTIAL';
function database(db:PGlite,observe?:(sql:string)=>void):SourceSnapshotDatabase {
  return {transaction:callback=>db.transaction(tx=>callback({query:async(sql,parameters)=>{observe?.(sql);return {rows:(await tx.query(sql,parameters)).rows as Record<string,unknown>[]};}}))};
}
function recording():{sink:SourceSnapshotSink;frames:SourceSnapshotFrame[];completed:SourceSnapshotManifest[];aborted:()=>number}{
  const frames:SourceSnapshotFrame[]=[],completed:SourceSnapshotManifest[]=[];let aborted=0;
  return {frames,completed,aborted:()=>aborted,sink:{
    async write(frame){frames.push(JSON.parse(JSON.stringify(frame)));},
    async complete(manifest){completed.push(JSON.parse(JSON.stringify(manifest)));},
    async abort(){aborted++;},
  }};
}
function errorCode(code:string,phase?:string){return (error:unknown)=>{
  assert.ok(error instanceof SourceSnapshotError);assert.equal(error.code,code);if(phase)assert.equal(error.phase,phase);
  assert.doesNotMatch(String(error)+JSON.stringify(error),new RegExp(fixtureMarker));assert.equal((error as Error&{cause?:unknown}).cause,undefined);return true;
};}
async function state(db:PGlite){
  const tables=(await db.query<{tablename:string}>("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
  const values=[];for(const {tablename}of tables)values.push([tablename,(await db.query('SELECT to_jsonb(t)::text AS row FROM '+quote(tablename)+' t ORDER BY to_jsonb(t)::text')).rows]);
  return digest(values);
}
function cells(frames:SourceSnapshotFrame[],table:string){return frames.flatMap(frame=>frame.type==='table-rows'&&frame.table===table?frame.cells:[]);}
function schema(frames:SourceSnapshotFrame[],table:string){const first=frames.find(frame=>frame.type==='database-schema');assert.ok(first&&first.type==='database-schema');const value=first.tables.find(item=>item.name===table);assert.ok(value);return value;}
async function lazyDDL(){
  const results=[];for(const file of ['execution-policy.ts','reader-sync.ts','native-drafts.ts']){
    const source=await readFile('src/lib/workbench/'+file,'utf8');
    for(const match of source.matchAll(/CREATE TABLE IF NOT EXISTS (wb_[a-z_]+)\(([^`]+?)\)`/g))results.push('CREATE TABLE IF NOT EXISTS '+match[1]+'('+match[2]+')');
  }return results.join(';\n');
}
async function featureDDL(){
  const results:string[]=[];
  for(const file of ['execution-policy.ts','reader-sync.ts','native-drafts.ts','import-reader.ts']){
    const source=await readFile('src/lib/workbench/'+file,'utf8');
    for(const match of source.matchAll(/\b(?:client\.)?query\((`[^`]*`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/g)){
      const literal=match[1];let value=literal.slice(1,-1);
      if(literal.startsWith("'"))value=value.replaceAll("\\'","'").replaceAll('\\\\','\\');else if(literal.startsWith('"'))value=JSON.parse(literal);
      if(/^\s*(CREATE|ALTER)\b/.test(value)){assert.equal(value.includes('${'),false);results.push(value);}
    }
  }return results;
}

test('source snapshots preserve complete private database state through one existing read-only instance',async t=>{
  const db=new PGlite();await db.waitReady;
  try{
    const reader=(await readFile('scripts/migrate.mjs','utf8')).match(/const sql = `([\s\S]*?)`;/);assert.ok(reader);await db.exec(reader[1]);await db.exec(statements.join(';\n'));
    await t.test('known required tables and absent lazy tables are inventoried without creating them',async()=>{
      const before=await state(db),output=recording(),result=await captureSourceSnapshot({database:database(db),sink:output.sink});
      assert.equal(result.coverage,'database');assert.deepEqual(result.media,{status:'not_included'});assert.equal(result.tables.length,15);assert.equal(result.optionalTablesAbsent.length,7);
      assert.equal(result.sequences.length,6);assert.ok(result.sequences.every(row=>typeof row.lastValue==='string'&&typeof row.max==='string'));
      assert.equal(output.completed.length,1);assert.equal(output.aborted(),0);assert.equal(await state(db),before);
      assert.ok(result.tables.every(row=>row.rowCount>=0&&/^[a-f0-9]{64}$/.test(row.columnSha256)));
      assert.ok(output.frames.every(frame=>['database-schema','table-rows','table-end'].includes(frame.type)));
    });
    await db.exec(await lazyDDL());
    await db.exec(`INSERT INTO wb_users(id,email,name,password_hash) VALUES('snapshot-owner','snapshot@example.invalid','Fixture Owner','${fixtureMarker}');
      INSERT INTO wb_agents(id,name,token_hash,scopes) VALUES('snapshot-agent','Fixture Agent','fixture-hash','["articles:read","tasks:write"]');
      INSERT INTO wb_sessions(token_hash,user_id,expires_at) VALUES('fixture-session-hash','snapshot-owner','2030-01-01T00:00:00Z');
      INSERT INTO wb_records(id,kind,data,revision,created_at,updated_at,deleted_at) VALUES('archived-fixture','projects','{"title":"Archived private draft","body":"Original body"}',3,'2026-10-28T12:34:56.123456Z','2026-10-28T12:35:56.654321Z','2026-10-28T12:36:00.111222Z');
      INSERT INTO wb_record_versions(record_id,revision,data,actor_id) VALUES('archived-fixture',1,'{"title":"First private draft"}','snapshot-owner'),('archived-fixture',2,'{"title":"Second private draft"}','snapshot-agent'),('archived-fixture',3,'{"title":"Archived private draft","body":"Original body"}','snapshot-agent');
      INSERT INTO wb_record_secrets(record_id,encrypted,names) VALUES('archived-fixture','${fixtureMarker}','["apiKey"]');
      INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,details) VALUES('audit-fixture','snapshot-agent','agent','Fixture Agent','record.created','{"private":"${fixtureMarker}"}');
      INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint,result) VALUES('snapshot-agent','create:tasks','fixture-idempotency','fixture-fingerprint','{"id":"archived-fixture","revision":3}');
      INSERT INTO wb_execution_usage(id,token_hash,actor_id,actor_name,task,resource_id,status,reserved_tokens,usage_status,day_key,month_key,created_at,policy_revision) VALUES('usage-fixture','fixture-usage-hash','snapshot-agent','Fixture Agent','ai','archived-fixture','reserved',9007199254740993,'pending','2026-10-28','2026-10-01','2026-10-28T12:34:56.123456Z',1);
      INSERT INTO wb_publication_draft_state(native_key,head_task_id,operation_task_id,operation_action,public_task_id) VALUES('fixture-native','archived-fixture','archived-fixture','publish','archived-fixture');
      INSERT INTO wb_reader_sync_state(id,status,lease_token,bootstrap_complete) VALUES(1,'running','fixture-lease',true);`);
    for(let index=0;index<41;index++)await db.query('INSERT INTO wb_records(id,kind,data) VALUES($1,$2,$3::jsonb)',['row-'+String(index).padStart(3,'0'),'articles','{"title":"Fixture '+index+'","n":9007199254740993,"body":"中文\\nquote\\\""}']);
    const baseline=await state(db);

    await t.test('full pagination keeps archives, all history, hashes, JSON numbers, microseconds, leases and fences',async()=>{
      const output=recording(),sql:string[]=[],result=await captureSourceSnapshot({database:database(db,statement=>sql.push(statement)),sink:output.sink,limits:{pageSize:3}});
      assert.equal(result.tables.length,22);assert.deepEqual(result.optionalTablesAbsent,[]);
      const records=cells(output.frames,'wb_records'),columns=schema(output.frames,'wb_records').columns;assert.equal(records.length,42);
      const id=columns.findIndex(column=>column.name==='id'),data=columns.findIndex(column=>column.name==='data'),created=columns.findIndex(column=>column.name==='created_at'),deleted=columns.findIndex(column=>column.name==='deleted_at');
      const archived=records.find(row=>row[id]==='archived-fixture')!;assert.ok(archived[deleted]);assert.equal(archived[created],'2026-10-28 12:34:56.123456+00');
      assert.ok(records.some(row=>row[data]?.includes('9007199254740993')));assert.equal(cells(output.frames,'wb_record_versions').length,3);
      assert.equal(cells(output.frames,'wb_record_secrets')[0][1],fixtureMarker);
      const usage=cells(output.frames,'wb_execution_usage')[0],usageColumns=schema(output.frames,'wb_execution_usage').columns;assert.equal(usage[usageColumns.findIndex(column=>column.name==='reserved_tokens')],'9007199254740993');
      const sync=cells(output.frames,'wb_reader_sync_state')[0],syncColumns=schema(output.frames,'wb_reader_sync_state').columns;assert.equal(sync[syncColumns.findIndex(column=>column.name==='lease_token')],'fixture-lease');
      assert.equal(cells(output.frames,'wb_publication_draft_state')[0][2],'archived-fixture');
      assert.ok(sql[0].includes('REPEATABLE READ READ ONLY'));assert.ok(sql.some(statement=>statement.includes('COLLATE "C"')));
      assert.ok(sql.filter(statement=>statement.startsWith('SELECT "')).every(statement=>statement.includes('::text AS "c')));
      assert.doesNotMatch(JSON.stringify(result),new RegExp(fixtureMarker));assert.equal(await state(db),baseline);
    });

    await t.test('data hashes and table receipts do not depend on page boundaries',async()=>{
      const first=await captureSourceSnapshot({database:database(db),sink:recording().sink,limits:{pageSize:1}}),second=await captureSourceSnapshot({database:database(db),sink:recording().sink,limits:{pageSize:17}});
      assert.notEqual(first.snapshotId,second.snapshotId);assert.equal(first.dataSha256,second.dataSha256);assert.equal(first.schemaSha256,second.schemaSha256);assert.deepEqual(first.tables,second.tables);
    });

    const featureStatements=await featureDDL();await db.exec(featureStatements.join(';\n'));
    await t.test('the encrypted schema frame includes trusted constraints, indexes, complete Reader triggers and function, while the safe manifest has only counts and hash',async()=>{
      const output=recording(),result=await captureSourceSnapshot({database:database(db),sink:output.sink}),first=output.frames[0];assert.equal(first.type,'database-schema');if(first.type!=='database-schema')throw new Error('Fixture schema frame missing');
      assert.deepEqual(result.schemaObjectCounts,{constraint:203,index:49,trigger:2,function:1});assert.equal(first.schemaObjects.length,255);
      assert.ok(first.schemaObjects.some(object=>object.kind==='constraint'&&object.properties.subtype==='f'&&object.definition.includes('ON DELETE CASCADE')));
      assert.ok(first.schemaObjects.some(object=>object.kind==='constraint'&&object.properties.subtype==='n'));
      assert.ok(first.schemaObjects.some(object=>object.kind==='index'&&object.properties.is_unique===true));
      assert.ok(first.schemaObjects.some(object=>object.kind==='trigger'&&object.name==='wb_reader_item_changes'));
      assert.ok(first.schemaObjects.some(object=>object.kind==='function'&&object.name==='wb_reader_enqueue_digest'));
      assert.equal('schemaObjects' in result,false);assert.doesNotMatch(JSON.stringify(result),/CREATE (?:OR REPLACE )?(?:FUNCTION|INDEX)/);
      const functionDDL=featureStatements.find(statement=>statement.startsWith('CREATE OR REPLACE FUNCTION'))!;
      await db.exec(functionDDL.replaceAll('\r\n','\n'));await captureSourceSnapshot({database:database(db),sink:recording().sink});assert.equal(await state(db),baseline);
    });

    await t.test('the attachment hook runs after every table inside the same read-only transaction, and completion waits for commit',async()=>{
      const output=recording();let committed=false,hook=false;
      const adapter:SourceSnapshotDatabase={transaction:async callback=>{const value=await database(db).transaction(callback);committed=true;return value;}};
      const result=await captureSourceSnapshot({database:adapter,sink:{...output.sink,async complete(value,signal){assert.equal(committed,true);assert.equal(hook,true);await output.sink.complete(value,signal);}},withinSnapshot:async tx=>{
        assert.equal(committed,false);assert.equal(output.frames.filter(frame=>frame.type==='table-end').length,22);assert.equal((await tx.query("SELECT current_setting('transaction_read_only') AS value")).rows[0].value,'on');hook=true;
      }});assert.equal(result.media.status,'not_included');
    });

    await t.test('a same-instance concurrent writer waits until the snapshot hook releases',async()=>{
      let enter!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>enter=resolve),hold=new Promise<void>(resolve=>release=resolve);let written=false;
      const output=recording(),operation=captureSourceSnapshot({database:database(db),sink:output.sink,withinSnapshot:async tx=>{const count=(await tx.query('SELECT COUNT(*)::text AS n FROM wb_records')).rows[0].n;enter();await hold;assert.equal((await tx.query('SELECT COUNT(*)::text AS n FROM wb_records')).rows[0].n,count);}});
      await started;const queued=db.query("INSERT INTO wb_records(id,kind,data) VALUES('queued-writer','articles','{\"title\":\"Queued fixture\"}')").then(()=>{written=true;});await new Promise(resolve=>setTimeout(resolve,40));assert.equal(written,false);release();const result=await operation;await queued;
      assert.equal(result.tables.find(table=>table.name==='wb_records')?.rowCount,42);assert.equal(written,true);await db.query("DELETE FROM wb_records WHERE id='queued-writer'");assert.equal(await state(db),baseline);
    });

    await t.test('an attachment cannot mutate the read-only database; its raw error is withheld',async()=>{
      let pgCode='';const output=recording();await assert.rejects(()=>captureSourceSnapshot({database:database(db),sink:output.sink,withinSnapshot:async tx=>{try{await tx.query("INSERT INTO wb_records(id,kind,data) VALUES('not-permitted','articles','{\"title\":\"No write\"}')");}catch(error){pgCode=(error as {code:string}).code;throw error;}}}),errorCode('attachment_failed','attachment'));
      assert.equal(pgCode,'25006');assert.equal(output.completed.length,0);assert.equal(output.aborted(),1);assert.equal(await state(db),baseline);
    });

    for(const [label,setup,cleanup,expected]of [
      ['unknown namespace','CREATE SCHEMA unexpected_snapshot_schema','DROP SCHEMA unexpected_snapshot_schema','unsupported_schema'],
      ['unknown table','CREATE TABLE unexpected_snapshot_table(id integer)','DROP TABLE unexpected_snapshot_table','unsupported_schema'],
      ['unknown view','CREATE VIEW unexpected_snapshot_view AS SELECT 1 AS id','DROP VIEW unexpected_snapshot_view','unsupported_schema'],
      ['unknown sequence','CREATE SEQUENCE unexpected_snapshot_sequence','DROP SEQUENCE unexpected_snapshot_sequence','unsupported_schema'],
      ['unknown column',"ALTER TABLE wb_records ADD COLUMN unexpected_snapshot_column text DEFAULT '"+fixtureMarker+"'",'ALTER TABLE wb_records DROP COLUMN unexpected_snapshot_column','schema_mismatch'],
      ['wrong primitive type','ALTER TABLE page_dwells ALTER COLUMN duration_ms TYPE bigint','ALTER TABLE page_dwells ALTER COLUMN duration_ms TYPE integer','schema_mismatch'],
      ['unexpected default',"ALTER TABLE wb_records ALTER COLUMN data SET DEFAULT '{\"private\":\""+fixtureMarker+"\"}'::jsonb","ALTER TABLE wb_records ALTER COLUMN data SET DEFAULT '{}'::jsonb",'schema_mismatch'],
      ['nullable required column','ALTER TABLE wb_agents ALTER COLUMN name DROP NOT NULL','ALTER TABLE wb_agents ALTER COLUMN name SET NOT NULL','schema_mismatch'],
      ['changed primary key','ALTER TABLE page_dwells DROP CONSTRAINT page_dwells_pkey','ALTER TABLE page_dwells ADD PRIMARY KEY(id)','schema_mismatch'],
      ['unknown CHECK constraint','ALTER TABLE page_dwells ADD CONSTRAINT snapshot_unexpected_check CHECK(duration_ms>=0)','ALTER TABLE page_dwells DROP CONSTRAINT snapshot_unexpected_check','unsupported_schema'],
      ['changed known CHECK','ALTER TABLE wb_records DROP CONSTRAINT wb_records_revision_check; ALTER TABLE wb_records ADD CONSTRAINT wb_records_revision_check CHECK(revision>=1)','ALTER TABLE wb_records DROP CONSTRAINT wb_records_revision_check; ALTER TABLE wb_records ADD CONSTRAINT wb_records_revision_check CHECK(revision>0)','unsupported_schema'],
      ['unknown FK','ALTER TABLE page_dwells ADD CONSTRAINT snapshot_unexpected_fk FOREIGN KEY(id) REFERENCES page_views(id)','ALTER TABLE page_dwells DROP CONSTRAINT snapshot_unexpected_fk','unsupported_schema'],
      ['changed known FK','ALTER TABLE wb_sessions DROP CONSTRAINT wb_sessions_user_id_fkey; ALTER TABLE wb_sessions ADD CONSTRAINT wb_sessions_user_id_fkey FOREIGN KEY(user_id) REFERENCES wb_users(id) ON DELETE RESTRICT','ALTER TABLE wb_sessions DROP CONSTRAINT wb_sessions_user_id_fkey; ALTER TABLE wb_sessions ADD CONSTRAINT wb_sessions_user_id_fkey FOREIGN KEY(user_id) REFERENCES wb_users(id) ON DELETE CASCADE','unsupported_schema'],
      ['missing known FK','ALTER TABLE wb_sessions DROP CONSTRAINT wb_sessions_user_id_fkey','ALTER TABLE wb_sessions ADD CONSTRAINT wb_sessions_user_id_fkey FOREIGN KEY(user_id) REFERENCES wb_users(id) ON DELETE CASCADE','schema_mismatch'],
      ['unknown unique index','CREATE UNIQUE INDEX snapshot_unexpected_unique ON wb_records(id,kind)','DROP INDEX snapshot_unexpected_unique','unsupported_schema'],
      ['known index changed to unique','DROP INDEX wb_records_kind_date; CREATE UNIQUE INDEX wb_records_kind_date ON wb_records(id,kind)','DROP INDEX wb_records_kind_date; CREATE INDEX wb_records_kind_date ON wb_records(kind,updated_at DESC) WHERE deleted_at IS NULL','unsupported_schema'],
      ['disabled known Reader trigger','ALTER TABLE digest_items DISABLE TRIGGER wb_reader_item_changes','ALTER TABLE digest_items ENABLE TRIGGER wb_reader_item_changes','unsupported_schema'],
      ['unknown trigger',"CREATE TRIGGER snapshot_unexpected_trigger BEFORE UPDATE ON wb_records FOR EACH ROW EXECUTE FUNCTION wb_reader_enqueue_digest()",'DROP TRIGGER snapshot_unexpected_trigger ON wb_records','unsupported_schema'],
      ['unknown function','CREATE FUNCTION snapshot_unexpected_function() RETURNS integer LANGUAGE SQL AS $$SELECT 1$$','DROP FUNCTION snapshot_unexpected_function()','unsupported_schema'],
      ['unknown enum type',"CREATE TYPE snapshot_unexpected_enum AS ENUM('fixture')",'DROP TYPE snapshot_unexpected_enum','unsupported_schema'],
      ['unknown rule','CREATE RULE snapshot_unexpected_rule AS ON UPDATE TO wb_records DO ALSO NOTHING','DROP RULE snapshot_unexpected_rule ON wb_records','unsupported_schema'],
      ['unknown disabled policy','CREATE POLICY snapshot_unexpected_policy ON wb_records USING(true)','DROP POLICY snapshot_unexpected_policy ON wb_records','unsupported_schema'],
      ['changed column collation','ALTER TABLE wb_agents ALTER COLUMN name TYPE text COLLATE "C"','ALTER TABLE wb_agents ALTER COLUMN name TYPE text COLLATE "default"','schema_mismatch'],
    ])await t.test('rejects '+label+' before emitting private rows',async()=>{
      const output=recording();await db.exec(setup);try{await assert.rejects(()=>captureSourceSnapshot({database:database(db),sink:output.sink}),errorCode(expected,'catalog'));assert.equal(output.frames.length,0);assert.equal(output.completed.length,0);assert.equal(output.aborted(),1);}finally{await db.exec(cleanup);}
    });

    await t.test('a changed enqueue body and a missing trigger cannot masquerade as the known schema',async()=>{
      const restore=featureStatements.find(statement=>statement.startsWith('CREATE OR REPLACE FUNCTION'))!;
      await db.exec('CREATE OR REPLACE FUNCTION wb_reader_enqueue_digest() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$');
      try{await assert.rejects(()=>captureSourceSnapshot({database:database(db),sink:recording().sink}),errorCode('unsupported_schema','catalog'));}finally{await db.exec(restore);}
      await db.exec('DROP TRIGGER wb_reader_item_changes ON digest_items');
      try{await assert.rejects(()=>captureSourceSnapshot({database:database(db),sink:recording().sink}),errorCode('schema_mismatch','catalog'));}finally{await db.exec(featureStatements.find(statement=>statement.startsWith('CREATE OR REPLACE TRIGGER wb_reader_item_changes'))!);}
    });

    await t.test('attachment callbacks cannot finish, roll back or reconfigure the enclosing transaction',async()=>{
      for(const sql of ['COMMIT','ROLLBACK',"SET TRANSACTION READ WRITE",'SELECT 1; COMMIT']){
        const output=recording();await assert.rejects(()=>captureSourceSnapshot({database:database(db),sink:output.sink,withinSnapshot:async tx=>{await tx.query(sql);}}),errorCode('attachment_failed','attachment'));assert.equal(output.completed.length,0);
      }assert.equal(await state(db),baseline);
    });

    await t.test('large sequence positions remain decimal strings in every frame and manifest',async()=>{
      await db.query("SELECT setval('page_views_id_seq',9007199254740993,true)");try{
        const output=recording(),result=await captureSourceSnapshot({database:database(db),sink:output.sink});assert.equal(result.sequences.find(row=>row.name==='page_views_id_seq')?.lastValue,'9007199254740993');const first=output.frames[0];assert.equal(first.type,'database-schema');if(first.type==='database-schema')assert.equal(first.sequences.find(row=>row.name==='page_views_id_seq')?.lastValue,'9007199254740993');
      }finally{await db.query("SELECT setval('page_views_id_seq',1,false)");}
    });

    await t.test('positive bounded options, total rows, table rows, cells and frames fail without truncating a successful snapshot',async()=>{
      for(const limits of [{pageSize:0},{maxRows:4},{maxRowsPerTable:4},{maxCellBytes:16},{maxBytes:100},{maxPageBytes:100}]){
        const output=recording();await assert.rejects(()=>captureSourceSnapshot({database:database(db),sink:output.sink,limits}),errorCode(limits.pageSize===0?'invalid_options':'limit_exceeded'));assert.equal(output.completed.length,0);assert.equal(output.aborted(),1);
      }assert.equal(await state(db),baseline);
    });

    await t.test('write and cleanup failures cannot expose private errors or produce a completion marker',async()=>{
      const output=recording();await assert.rejects(()=>captureSourceSnapshot({database:database(db),sink:{...output.sink,async write(frame){if(frame.type==='table-rows'&&frame.table==='wb_records')throw new Error(fixtureMarker);await output.sink.write(frame);},async abort(){await output.sink.abort();throw new Error(fixtureMarker);}}}),error=>{errorCode('sink_failed','rows')(error);assert.equal((error as SourceSnapshotError).cleanupFailed,true);return true;});
      assert.equal(output.completed.length,0);assert.equal(output.aborted(),1);assert.equal(await state(db),baseline);
    });

    await t.test('errors are reconstructed from fixed codes rather than retaining mutable driver error fields',async()=>{
      const output=recording(),adapter:SourceSnapshotDatabase={transaction:async()=>{const error=new SourceSnapshotError('database_failed','transaction');error.message=fixtureMarker;Object.assign(error,{privateData:fixtureMarker});throw error;}};
      await assert.rejects(()=>captureSourceSnapshot({database:adapter,sink:output.sink}),error=>{errorCode('database_failed','transaction')(error);assert.equal((error as {privateData?:unknown}).privateData,undefined);return true;});assert.equal(output.completed.length,0);
    });

    await t.test('malformed non-text cells fail without leaking values or mutating the source',async()=>{
      const output=recording(),adapter:SourceSnapshotDatabase={transaction:callback=>database(db).transaction(tx=>callback({query:async(sql,parameters)=>{const result=await tx.query(sql,parameters);if(sql.includes('FROM "public"."wb_records" ORDER BY')&&result.rows.length)result.rows[0].c2={private:fixtureMarker};return result;}}))};
      await assert.rejects(()=>captureSourceSnapshot({database:adapter,sink:output.sink}),errorCode('invalid_cell','rows'));assert.equal(output.completed.length,0);assert.equal(await state(db),baseline);
    });

    await t.test('commit failure prevents complete, while a complete failure invokes pending cleanup',async()=>{
      const before=recording(),failure:SourceSnapshotDatabase={transaction:async callback=>{await database(db).transaction(callback);throw new Error(fixtureMarker);}};
      await assert.rejects(()=>captureSourceSnapshot({database:failure,sink:before.sink}),errorCode('database_failed','commit'));assert.equal(before.completed.length,0);assert.equal(before.aborted(),1);
      const after=recording();await assert.rejects(()=>captureSourceSnapshot({database:database(db),sink:{...after.sink,async complete(){throw new Error(fixtureMarker);}}}),errorCode('sink_failed','complete'));assert.equal(after.completed.length,0);assert.equal(after.aborted(),1);assert.equal(await state(db),baseline);
    });

    await t.test('pre-aborted and mid-capture requests release the transaction and queued writers',async()=>{
      const cancelled=new AbortController();cancelled.abort();let began=false;const output=recording();await assert.rejects(()=>captureSourceSnapshot({database:{transaction:async()=>{began=true;throw new Error();}},sink:output.sink,signal:cancelled.signal}),errorCode('aborted','options'));assert.equal(began,false);
      const control=new AbortController(),mid=recording();let enter!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>enter=resolve),hold=new Promise<void>(resolve=>release=resolve);
      const operation=captureSourceSnapshot({database:database(db),sink:mid.sink,signal:control.signal,withinSnapshot:async()=>{enter();await hold;}});const rejected=assert.rejects(operation,errorCode('aborted','attachment'));
      await started;const queued=db.query("INSERT INTO wb_records(id,kind,data) VALUES('after-cancel','articles','{\"title\":\"After cancel\"}')");control.abort();release();await rejected;await queued;
      assert.equal(mid.completed.length,0);assert.equal(mid.aborted(),1);await db.query("DELETE FROM wb_records WHERE id='after-cancel'");assert.equal(await state(db),baseline);
    });

    await t.test('UTF-8 JSON frames are byte-bounded independently of SQL page size, including escaped text',async()=>{
      const body=String.fromCharCode(92).repeat(4000)+'中文';
      for(let index=0;index<40;index++)await db.query('INSERT INTO wb_records(id,kind,data) VALUES($1,$2,$3::jsonb)',['large-'+index,'projects',JSON.stringify({title:'Fixture large '+index,body})]);
      const output=recording(),maximum=256*1024;let recordPages=0;try{
        const result=await captureSourceSnapshot({database:database(db,sql=>{if(sql.includes('FROM "public"."wb_records" ORDER BY'))recordPages++;}),sink:output.sink,limits:{pageSize:250,maxPageBytes:maximum}});
        assert.ok(output.frames.every(frame=>Buffer.byteLength(JSON.stringify(frame))+1<=maximum));assert.equal(result.tables.find(table=>table.name==='wb_records')?.rowCount,82);assert.equal(cells(output.frames,'wb_records').length,82);
        assert.ok(output.frames.filter(frame=>frame.type==='table-rows'&&frame.table==='wb_records').length>recordPages,'encoded byte slicing must split at least one SQL page');
      }finally{await db.query("DELETE FROM wb_records WHERE id LIKE 'large-%'");}assert.equal(await state(db),baseline);
    });

    await t.test('one encoded row exceeding the frame ceiling is rejected rather than truncating a cell',async()=>{
      await db.query('INSERT INTO wb_records(id,kind,data) VALUES($1,$2,$3::jsonb)',['oversized-frame','projects',JSON.stringify({title:'Fixture oversized encoded row',body:'\\'.repeat(100000)})]);const output=recording();
      try{await assert.rejects(()=>captureSourceSnapshot({database:database(db),sink:output.sink,limits:{pageSize:250,maxPageBytes:256*1024}}),errorCode('limit_exceeded','rows'));assert.equal(output.completed.length,0);assert.equal(output.aborted(),1);}finally{await db.query("DELETE FROM wb_records WHERE id='oversized-frame'");}assert.equal(await state(db),baseline);
    });
  }finally{await db.close();}
});
