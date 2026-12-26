import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {PGlite} from '@electric-sql/pglite';

const run=promisify(execFile);
mkdirSync(join(process.cwd(),'var'),{recursive:true});
const path=mkdtempSync(join(process.cwd(),'var','wb-theme-migration-'));
async function migrate(){const {stdout}=await run(process.execPath,['scripts/migrate.mjs'],{cwd:process.cwd(),env:{...process.env,LOCAL_PGLITE_PATH:path}});assert.match(stdout,/migrate ok/);}

test('actual migration fills missing seeds and preserves Owner-edited/paused/archived theme configuration on every run',async()=>{
  let db=new PGlite(path);
  try{
    // Pre-frequency Reader schema with real slug conflicts, rather than a new empty DB.
    await db.exec("CREATE TABLE topics(id SERIAL PRIMARY KEY,name TEXT NOT NULL,slug TEXT NOT NULL UNIQUE,description TEXT NOT NULL DEFAULT '',query_hints TEXT NOT NULL DEFAULT '',enabled BOOLEAN NOT NULL DEFAULT TRUE,sort_order INT NOT NULL DEFAULT 0,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),deleted_at TIMESTAMPTZ)");
    await db.exec("INSERT INTO topics(name,slug,description,query_hints,enabled,sort_order,created_at,deleted_at) VALUES ('Owner AI name','ai','Owner description','Owner own keywords',FALSE,91,'2025-01-02T03:04:05Z',NULL),('Archived tools','tools','Archived description','Archived keywords',FALSE,-18,'2025-02-03T04:05:06Z','2026-10-01T00:00:00Z'),('Custom industry','automotive-tech','Custom description','Automotive keywords',TRUE,57,'2025-03-04T05:06:07Z',NULL)");
    const before=(await db.query<Record<string,unknown>>('SELECT * FROM topics ORDER BY id')).rows;
    await db.close();
    await migrate();
    db=new PGlite(path);
    const migrated=(await db.query<Record<string,unknown>>('SELECT * FROM topics ORDER BY id')).rows;
    for(const original of before){const row=migrated.find(item=>item.slug===original.slug)!;assert.ok(row);const {collection_interval_days,...rest}=row;assert.deepEqual(rest,original);assert.equal(collection_interval_days,1);}
    assert.equal(migrated.length,4);const market=migrated.find(item=>item.slug==='market')!;assert.equal(market.enabled,true);assert.equal(market.collection_interval_days,1);assert.equal(market.name,'公司与市场');
    await db.exec("UPDATE topics SET collection_interval_days=7 WHERE slug='ai'; UPDATE topics SET collection_interval_days=365 WHERE slug='tools'; UPDATE topics SET collection_interval_days=23 WHERE slug='automotive-tech'");
    const configured=(await db.query('SELECT * FROM topics ORDER BY id')).rows;
    await db.close();
    await migrate();
    db=new PGlite(path);
    assert.deepEqual((await db.query('SELECT * FROM topics ORDER BY id')).rows,configured);
    await assert.rejects(()=>db.exec("UPDATE topics SET collection_interval_days=366 WHERE slug='ai'"),error=>(error as {code?:string}).code==='23514');
    assert.equal((await db.query<{enabled:boolean;deleted_at:Date}>('SELECT enabled,deleted_at FROM topics WHERE slug=$1',['tools'])).rows[0].enabled,false);
  }finally{await db.close();}
});
