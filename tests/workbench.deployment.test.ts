import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync} from 'node:fs';
import {mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {join,resolve,dirname,basename} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes,createHash} from 'node:crypto';
import {runDeploymentMigrations} from '../scripts/migrate-deployment.mjs';
import {GET as health} from '../src/app/api/health/route';
import {setupOwner,loginOwner} from '../src/lib/workbench/auth';
import {query} from '../src/lib/db';

const execute=promisify(execFile),repository=process.cwd();
mkdirSync(join(repository,'var'),{recursive:true});const database=mkdtempSync(join(repository,'var','wb-deployment-test-'));process.env.LOCAL_PGLITE_PATH=database;
async function closeEmbedded(){const shared=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(shared.readerEmbedded)await(await shared.readerEmbedded).close();delete shared.readerEmbedded;}
after(closeEmbedded);

test('deployment entry runs Reader before Workbench and stops on either failure without exposing driver output',async()=>{
  const calls:string[]=[];let finishReader!:()=>void;const readerPending=new Promise<void>(resolve=>{finishReader=resolve;});
  const pending=runDeploymentMigrations({run:async(script:string)=>{calls.push(script);if(calls.length===1)await readerPending;}});
  await Promise.resolve();assert.deepEqual(calls,['scripts/migrate.mjs']);finishReader();assert.deepEqual(await pending,{ok:true,completed:['reader','workbench']});assert.deepEqual(calls,['scripts/migrate.mjs','scripts/migrate-workbench.mjs']);
  for(const failure of ['reader','workbench']){
    const attempted:string[]=[];await assert.rejects(()=>runDeploymentMigrations({run:async(script:string)=>{attempted.push(script);if(script===(failure==='reader'?'scripts/migrate.mjs':'scripts/migrate-workbench.mjs'))throw new Error('DO_NOT_LEAK_UPSTREAM');}}),(error:any)=>error.code===failure+'_migration_failed'&&!error.message.includes('DO_NOT_LEAK_UPSTREAM'));
    assert.equal(attempted.length,failure==='reader'?1:2);
  }
});

test('actual one-shot entry exits nonzero and never reaches Workbench after a failing Reader process',async()=>{
  const root=await (await import('node:fs/promises')).mkdtemp(join(tmpdir(),'reader-migration-gate-'));await mkdir(join(root,'scripts'));
  try{
    await writeFile(join(root,'scripts','migrate.mjs'),"console.error('DO_NOT_LEAK_UPSTREAM'); process.exit(73);\n");
    await writeFile(join(root,'scripts','migrate-workbench.mjs'),"import {writeFile} from 'node:fs/promises'; await writeFile('workbench-started','must not happen');\n");
    await assert.rejects(()=>execute(process.execPath,[join(repository,'scripts','migrate-deployment.mjs')],{cwd:root,timeout:10000,windowsHide:true}),(error:any)=>error.code===1&&error.stderr.includes('reader')&&!error.stderr.includes('DO_NOT_LEAK_UPSTREAM'));
    await assert.rejects(()=>readFile(join(root,'workbench-started')),(error:any)=>error.code==='ENOENT');
  }finally{assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith('reader-migration-gate-'));await rm(root,{recursive:true,force:false});}
});

test('readiness is read-only and rejects empty/Reader-only schemas, then accepts the actual two migrations',async(t)=>{
  await t.test('empty database fails without creating any schema or returning internal errors',async()=>{
    const response=await health();assert.equal(response.status,503);assert.deepEqual(await response.json(),{ok:false,error:'数据库或必要迁移尚未就绪。'});
    assert.deepEqual((await query("SELECT to_regclass('topics')::text AS topics,to_regclass('wb_records')::text AS records")).rows[0],{topics:null,records:null});
  });
  await closeEmbedded();await execute(process.execPath,['scripts/migrate.mjs'],{cwd:repository,env:{...process.env,LOCAL_PGLITE_PATH:database},windowsHide:true,timeout:30000});
  await t.test('Reader-only database remains unready and no lazy Workbench table is created',async()=>{
    const response=await health();assert.equal(response.status,503);assert.equal((await query("SELECT to_regclass('wb_users')::text AS owner,to_regclass('wb_records')::text AS records")).rows[0].records,null);
  });
  await closeEmbedded();await runDeploymentMigrations({cwd:repository,env:{...process.env,LOCAL_PGLITE_PATH:database}});
  await t.test('both migrated schemas return the compatible public health payload and no private rows',async()=>{
    const before=(await query("SELECT COUNT(*)::int AS count FROM pg_tables WHERE schemaname='public'")).rows[0].count;
    const response=await health();assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');assert.deepEqual(await response.json(),{ok:true});
    assert.equal((await query("SELECT COUNT(*)::int AS count FROM pg_tables WHERE schemaname='public'")).rows[0].count,before);
  });
  await t.test('first registration creates the sole administrator atomically in production',async()=>{
    const prior={NODE_ENV:process.env.NODE_ENV,APP_URL:process.env.APP_URL,WB_OWNER_SETUP_CODE_SHA256:process.env.WB_OWNER_SETUP_CODE_SHA256};
    const setupCode=randomBytes(32).toString('base64url'),password=randomBytes(24).toString('hex'),body={email:'deployment-owner@example.invalid',password,name:'Isolated deployment owner',setupCode},other={...body,email:'second-owner@example.invalid'};
    const request=(setup=false)=>new Request('https://deployment.example.invalid/api/workbench/'+(setup?'setup':'login'),{method:'POST',headers:{Origin:'https://deployment.example.invalid'}});
    try{
      Object.assign(process.env,{NODE_ENV:'production',APP_URL:'https://deployment.example.invalid',WB_OWNER_SETUP_CODE_SHA256:createHash('sha256').update('reader-owner-claim-v1\0').update(setupCode).digest('hex')});
      const attempts=await Promise.allSettled([setupOwner(request(true),body),setupOwner(request(true),other)]),created=attempts.find((item):item is PromiseFulfilledResult<Awaited<ReturnType<typeof setupOwner>>>=>item.status==='fulfilled'),rejected=attempts.find(item=>item.status==='rejected');
      assert.ok(created);assert.ok(rejected&&rejected.status==='rejected');assert.equal((rejected.reason as any).code,'already_initialized');assert.equal((await query('SELECT COUNT(*)::int AS count FROM wb_users')).rows[0].count,1);assert.equal((await query('SELECT COUNT(*)::int AS count FROM wb_sessions')).rows[0].count,1);
      const loggedIn=await loginOwner(request(),created.value.user.email===body.email?body:other);assert.equal(loggedIn.user.id,created.value.user.id);
    }finally{for(const [key,value]of Object.entries(prior))if(value===undefined)delete process.env[key];else process.env[key]=value;}
  });
  await t.test('collection interval is mandatory even when every original table exists',async()=>{
    await query('ALTER TABLE topics DROP COLUMN collection_interval_days');assert.equal((await health()).status,503);
    await query('ALTER TABLE topics ADD COLUMN collection_interval_days INTEGER NOT NULL DEFAULT 1 CHECK(collection_interval_days BETWEEN 1 AND 365)');assert.equal((await health()).status,200);
  });
  await t.test('the new ingestion mapping must be migrated before readiness succeeds',async()=>{
    await query('DROP TABLE wb_article_ingest_keys');assert.equal((await health()).status,503);await closeEmbedded();
    await execute(process.execPath,['scripts/migrate-workbench.mjs'],{cwd:repository,env:{...process.env,LOCAL_PGLITE_PATH:database},windowsHide:true,timeout:30000});assert.equal((await health()).status,200);
  });
  await t.test('a required column missing after a partial/broken upgrade fails without returning its name',async()=>{
    await query('ALTER TABLE wb_records DROP COLUMN revision');const response=await health();assert.equal(response.status,503);assert.deepEqual(await response.json(),{ok:false,error:'数据库或必要迁移尚未就绪。'});
  });
});

test('Compose gates web on both migrations; the health bridge is explicit and read-only, never mounted by default',()=>{
  const compose=readFileSync(join(repository,'docker-compose.yml'),'utf8'),override=readFileSync(join(repository,'docker-compose.hermes-health.yml'),'utf8'),example=readFileSync(join(repository,'.env.example'),'utf8');
  assert.match(compose,/command: \["node", "scripts\/migrate-deployment\.mjs"\]/);assert.match(compose,/migrate: \{ condition: service_completed_successfully \}/);
  assert.match(compose,/ADMIN_TOKEN: \$\{ADMIN_TOKEN:\?/);assert.match(compose,/WB_SETUP_TOKEN: \$\{WB_SETUP_TOKEN:-\}/);assert.doesNotMatch(compose,/WB_HERMES_HEALTH_FILE|WB_PUBLIC_HERMES_JOB_ID|reader-hermes/);
  assert.match(override,/WB_HERMES_HEALTH_FILE: \/run\/reader-hermes\/hermes-reader\.json/);assert.match(override,/WB_PUBLIC_HERMES_JOB_ID: \$\{WB_PUBLIC_HERMES_JOB_ID:\?/);assert.match(override,/read_only: true/);assert.match(override,/create_host_path: false/);
  assert.match(compose,/reader_pg:\/var\/lib\/postgresql\/data/);assert.match(compose,/reader_media:\/app\/var\/media/);assert.match(example,/Preserve the current server value/);
});
