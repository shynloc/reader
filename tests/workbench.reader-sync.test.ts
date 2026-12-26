import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {query} from '../src/lib/db';
import {setupOwner,requireActor} from '../src/lib/workbench/auth';
import {createRecord,deleteRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {readerArticleId,READER_SOURCE} from '../src/lib/workbench/import-reader';
import {getReaderSyncStatus,syncReaderDatabase} from '../src/lib/workbench/reader-sync';
import {tickWorkbenchJobs} from '../src/lib/workbench/worker';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-reader-sync-'));Object.assign(process.env,{NODE_ENV:'test'});
const origin='http://127.0.0.1:4177';process.env.APP_URL=origin;
let clock=Date.now()+86400000;const now=()=>clock;
let owner:Actor;
const sourceItem=async(digestId:number,title:string,url='https://example.test/'+encodeURIComponent(title))=>(await query<{id:number}>("INSERT INTO digest_items(digest_id,title,source_url,summary,published_at) VALUES($1,$2,$3,'Fixture source summary','2026-10-09T08:00:00Z') RETURNING id",[digestId,title,url])).rows[0].id;
const articles=async()=>Number((await query<{count:string}>("SELECT COUNT(*)::text AS count FROM wb_records WHERE kind='articles'")).rows[0].count);
const run=(options:Record<string,any>={})=>syncReaderDatabase(owner,{now,force:true,...options});

test('ready SQL digests enter the workbench incrementally with durable queue and owner-preserving mappings',async(t)=>{
  try{
    await t.test('without Owner the worker waits; missing original tables have bounded explicit retry',async()=>{
      let calls=0;const waiting=await tickWorkbenchJobs({now,syncReaderDatabase:async()=>{calls++;throw new Error('must not sync');}});assert.equal(waiting.ownerFound,false);assert.equal(calls,0);
      const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'reader-sync@example.test',name:'Reader sync fixture',password:'Isolated reader sync fixture!'});owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie:setup.cookie.split(';')[0]}}));
      const absent=await run();assert.equal(absent.status,'unavailable');assert.equal(absent.errorCode,'reader_tables_unavailable');assert.equal(absent.nextRunAt,new Date(clock+30*60000).toISOString());const deferred=await syncReaderDatabase(owner,{now});assert.equal(deferred.status,'not_due');assert.equal(deferred.lastStatus,'unavailable');assert.equal(deferred.errorCode,'reader_tables_unavailable');
      await assert.rejects(()=>syncReaderDatabase({id:'fixture-agent',name:'Fixture agent',type:'agent',scopes:['*']}),e=>(e as {code:string}).code==='owner_required');
    });
    await query('CREATE TABLE topics(id SERIAL PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,enabled BOOLEAN NOT NULL DEFAULT TRUE,sort_order INT NOT NULL DEFAULT 0,deleted_at TIMESTAMPTZ)');
    await query("CREATE TABLE digests(id SERIAL PRIMARY KEY,topic_id INT NOT NULL REFERENCES topics(id),digest_date DATE NOT NULL,status TEXT NOT NULL DEFAULT 'ready',generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),notified_at TIMESTAMPTZ)");
    await query("CREATE TABLE digest_items(id SERIAL PRIMARY KEY,digest_id INT NOT NULL REFERENCES digests(id),kind TEXT NOT NULL DEFAULT 'other',item_group TEXT NOT NULL DEFAULT 'quality',title TEXT NOT NULL,summary TEXT NOT NULL DEFAULT '',why_matters TEXT NOT NULL DEFAULT '',source_url TEXT NOT NULL DEFAULT '',author TEXT NOT NULL DEFAULT '',published_at TIMESTAMPTZ,engagement JSONB NOT NULL DEFAULT '{}'::jsonb,score REAL NOT NULL DEFAULT 0,original_excerpt TEXT NOT NULL DEFAULT '',sort_order INT NOT NULL DEFAULT 0)");
    await query("INSERT INTO topics(name,slug) VALUES('Fixture AI','fixture-ai')");await query("INSERT INTO topics(name,slug,deleted_at) VALUES('Fixture archived','fixture-archived',NOW())");
    await query("INSERT INTO digests(topic_id,digest_date,status,generated_at) VALUES(1,'2026-10-09','ready','2026-10-09T09:00:00Z'),(1,'2026-10-10','draft','2026-10-09T09:00:00Z'),(2,'2026-10-09','ready','2026-10-09T09:00:00Z')");
    const firstId=await sourceItem(1,'Fixture first'),secondId=await sourceItem(1,'Fixture second');await sourceItem(1,'Fixture third');const draftId=await sourceItem(2,'Fixture pending edition');await sourceItem(3,'Fixture archived theme');
    await t.test('bootstrap is bounded by item/digest batches and then becomes an idle watermark',async()=>{
      const partial=await run({digestBatchSize:1,itemBatchSize:2});assert.equal(partial.created,2);assert.equal(partial.status,'catching_up');assert.ok(partial.pendingDigests>0);
      for(let i=0;i<5;i++){const result=await run({digestBatchSize:1,itemBatchSize:2});assert.ok(result.created<=2);if(result.status==='healthy')break;}
      assert.equal(await articles(),3);const status=await getReaderSyncStatus(owner);assert.equal(status.bootstrap_complete,true);assert.equal(status.status,'healthy');assert.ok(status.lastSuccessAt);assert.equal((await syncReaderDatabase(owner,{now})).status,'not_due');
      const first=await getRecord('articles',readerArticleId({title:'Fixture first',source_url:'https://example.test/Fixture%20first'},'fixture-ai','2026-10-09'),owner);assert.equal(first.data.readerItemId,firstId);assert.equal(first.data.publishedAt,'2026-10-09T08:00:00.000Z');assert.equal(first.data.sourceDate,'2026-10-09');assert.match(String(first.data.readerUrl),new RegExp('#item-'+firstId+'$'));
      assert.equal((await query('SELECT id FROM topics WHERE deleted_at IS NOT NULL')).rows.length,1);assert.equal((await query('SELECT * FROM wb_reader_item_map WHERE local_item_id=$1',[draftId])).rows.length,0);
    });
    await t.test('late rows, identical timestamps and ready transitions are captured without a date scan',async()=>{
      const late=await sourceItem(1,'Fixture late old-day item');await query("INSERT INTO digests(topic_id,digest_date,status,generated_at) VALUES(1,'2026-10-11','ready','2026-10-09T09:00:00Z')");const same=await sourceItem(4,'Fixture equal timestamp edition');
      await query("UPDATE digests SET status='ready' WHERE id=2");const result=await run({digestBatchSize:10});assert.equal(result.created,3);assert.equal(result.status,'healthy');
      for(const id of [late,same,draftId])assert.equal((await query('SELECT * FROM wb_reader_item_map WHERE local_item_id=$1',[id])).rows.length,1);
      const before=await query<{version:string}>('SELECT version::text FROM wb_reader_sync_queue WHERE digest_id=1');await query('UPDATE digests SET notified_at=NOW() WHERE id=1');assert.equal((await query<{version:string}>('SELECT version::text FROM wb_reader_sync_queue WHERE digest_id=1')).rows[0].version,before.rows[0].version);
      assert.equal((await run()).created,0);
    });
    await t.test('existing owner changes, reading flags and archives survive changed source and duplicates',async()=>{
      const mappings=(await query<{article_id:string;local_item_id:number}>('SELECT article_id,local_item_id FROM wb_reader_item_map WHERE local_item_id IN ($1,$2)',[firstId,secondId])).rows;
      const first=await getRecord('articles',mappings.find(row=>row.local_item_id===firstId)!.article_id,owner),second=await getRecord('articles',mappings.find(row=>row.local_item_id===secondId)!.article_id,owner);
      await updateRecord('articles',first.id,{title:'Owner edited title',content:'Owner edited body',read:true,starred:true},first.revision,owner);await deleteRecord('articles',second.id,second.revision,owner);
      const version=(await query<{version:string}>('SELECT version::text FROM wb_reader_sync_queue WHERE digest_id=1')).rows[0].version;
      const saved=await getRecord('articles',first.id,owner);await updateRecord('articles',first.id,{later:true},saved.revision,owner);assert.equal((await query<{version:string}>('SELECT version::text FROM wb_reader_sync_queue WHERE digest_id=1')).rows[0].version,version);
      await query("UPDATE digest_items SET title='Fixture source changed title',summary='Source correction' WHERE id=$1",[firstId]);await sourceItem(1,'Fixture second','https://example.test/Fixture%20second');const count=await articles();const result=await run();assert.equal(result.created,0);assert.equal(await articles(),count);
      const preserved=await getRecord('articles',first.id,owner);assert.equal(preserved.data.title,'Owner edited title');assert.equal(preserved.data.content,'Owner edited body');assert.equal(preserved.data.read,true);assert.equal(preserved.data.starred,true);assert.equal(preserved.data.later,true);
      assert.ok((await query('SELECT deleted_at FROM wb_records WHERE id=$1',[second.id])).rows[0].deleted_at);assert.equal((await query('SELECT COUNT(*)::text AS count FROM wb_records WHERE id=$1',[readerArticleId({title:'Fixture source changed title',source_url:'https://example.test/Fixture%20first'},'fixture-ai','2026-10-09')])).rows[0].count,'0');
    });
    await t.test('legacy source mappings win and native numeric collisions use an explicit local namespace',async()=>{
      const id=await sourceItem(4,'Fixture native collision'),legacy=await createRecord('articles',{title:'Owner imported legacy fixture'},owner);
      await query('INSERT INTO wb_reader_item_map(source_id,legacy_item_id,article_id,local_item_id,topic_slug,digest_date) VALUES($1,$2,$3,$4,$5,$6)',[READER_SOURCE,String(id),legacy.id,secondId,'fixture-ai','2026-10-09']);
      await run();const rows=(await query<{source_id:string;article_id:string}>('SELECT source_id,article_id FROM wb_reader_item_map WHERE local_item_id=$1',[id])).rows;assert.equal(rows.length,1);assert.equal(rows[0].source_id,READER_SOURCE+'#local-database');assert.notEqual(rows[0].article_id,legacy.id);assert.equal((await getRecord('articles',legacy.id,owner)).data.title,'Owner imported legacy fixture');
    });
    await t.test('a failing batch rolls articles, maps, audit and watermark back, then retries after persisted backoff',async()=>{
      await query("INSERT INTO digests(topic_id,digest_date,status) VALUES(1,'2026-10-12','ready')");const a=await sourceItem(5,'Fixture rollback first'),b=await sourceItem(5,'Fixture rollback reject');
      await query("CREATE FUNCTION wb_reader_test_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.data->>'title'='Fixture rollback reject' THEN RAISE EXCEPTION 'SECRET_FIXTURE_DIAGNOSTIC'; END IF; RETURN NEW; END $$");await query('CREATE TRIGGER wb_reader_test_reject BEFORE INSERT ON wb_records FOR EACH ROW EXECUTE FUNCTION wb_reader_test_reject()');
      const count=await articles(),previous=(await getReaderSyncStatus(owner)).lastSuccessAt,auditBefore=(await query('SELECT COUNT(*)::text AS count FROM wb_audit')).rows[0].count,versionsBefore=(await query('SELECT COUNT(*)::text AS count FROM wb_record_versions')).rows[0].count,failed=await run();assert.equal(failed.status,'failed');assert.equal(failed.errorCode,'reader_sync_failed');assert.equal(JSON.stringify(failed).includes('SECRET'),false);assert.equal(await articles(),count);assert.equal((await query('SELECT * FROM wb_reader_item_map WHERE local_item_id IN ($1,$2)',[a,b])).rows.length,0);assert.equal((await query('SELECT COUNT(*)::text AS count FROM wb_audit')).rows[0].count,auditBefore);assert.equal((await query('SELECT COUNT(*)::text AS count FROM wb_record_versions')).rows[0].count,versionsBefore);assert.equal((await getReaderSyncStatus(owner)).lastSuccessAt,previous);assert.equal((await syncReaderDatabase(owner,{now})).status,'not_due');
      const queue=(await query<{version:string;processed_version:string;item_cursor:number}>('SELECT version::text,processed_version::text,item_cursor FROM wb_reader_sync_queue WHERE digest_id=5')).rows[0];assert.notEqual(queue.version,queue.processed_version);assert.equal(queue.item_cursor,0);
      await query('DROP TRIGGER wb_reader_test_reject ON wb_records');clock+=61000;const retried=await syncReaderDatabase(owner,{now});assert.equal(retried.created,2);assert.equal(retried.status,'healthy');assert.equal(retried.errorCode,undefined);assert.equal((await getReaderSyncStatus(owner)).failure_streak,0);
    });
    await t.test('independent concurrent claimers cannot process one queue twice; expired leases are fenced',async()=>{
      await query("INSERT INTO digests(topic_id,digest_date,status) VALUES(1,'2026-10-13','ready')");for(let i=0;i<8;i++)await sourceItem(6,'Fixture concurrent '+i);
      const count=await articles();const results=await Promise.all([run(),run(),run()]);assert.equal(results.filter(result=>result.attempted).length,1);assert.equal(results.filter(result=>result.status==='busy').length,2);assert.equal(await articles(),count+8);
      const duplicates=await query('SELECT resource_id FROM wb_audit WHERE action=$1 GROUP BY resource_id HAVING COUNT(*)>1',['reader.synced']);assert.equal(duplicates.rows.length,0);
      await sourceItem(6,'Fixture expired lease');let reads=0;const expired=await syncReaderDatabase(owner,{force:true,now:()=>reads++===0?clock:clock+6*60000});assert.equal(expired.errorCode,'reader_sync_lease_lost');assert.equal(await articles(),count+8);
      clock+=7*60000;assert.equal((await run()).created,1);
    });
    await t.test('trigger installation is repeatable and worker uses the same bounded persisted schedule',async()=>{
      delete (globalThis as {wbReaderSyncTriggers?:Promise<void>}).wbReaderSyncTriggers;assert.equal((await run()).created,0);
      const definitions=await query<{definition:string}>("SELECT pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE tgname IN ('wb_reader_digest_changes','wb_reader_item_changes')");assert.equal(definitions.rows.length,2);assert.ok(definitions.rows.every(row=>row.definition.includes('UPDATE OF')));
      const newId=await sourceItem(6,'Fixture worker direct SQL');clock+=61000;const tick=await tickWorkbenchJobs({now,executePublicationTask:async()=>{throw new Error('No publishing fixture allowed');},syncRSS:async()=>{throw new Error('No RSS source expected');}});assert.equal(tick.readerSync?.created,1);assert.equal((await query('SELECT * FROM wb_reader_item_map WHERE local_item_id=$1',[newId])).rows.length,1);
      const next=await tickWorkbenchJobs({now});assert.equal(next.readerSync?.status,'not_due');
    });
  }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await(await state.readerEmbedded)?.close();state.readerEmbedded=undefined;}
});
