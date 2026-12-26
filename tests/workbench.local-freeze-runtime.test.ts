import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,realpath,rm,writeFile,symlink,lstat,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {allowsFixtureSource,isWithinFixture,localFreezeFixtureEnvironment,localFreezeFixturePlan,parseLocalFreezeFixtureOptions,removeLocalFreezeFixtureRoot,runLocalFreezeFixture,writeLocalFreezeBrowserConfig,type LocalFreezeBrowserConfig} from '../scripts/verify-local-freeze-runtime';

test('fresh freeze proof defaults to plan and rejects every external selector',async()=>{
  const options=parseLocalFreezeFixtureOptions([]);assert.deepEqual(options,{execute:false,fixtureOnly:false,browserFixture:false,port:4192});assert.equal(localFreezeFixturePlan(options).mode,'plan');
  for(const args of [['--execute'],['--browser-fixture','--execute'],['--browser-fixture','--browser-fixture'],['--hold'],['--source=var/development-db'],['--master=secret'],['--port=4191'],['--port=4176'],['--port=0'],['--port=4192','--port=4193'],['--execute','--execute']])assert.throws(()=>parseLocalFreezeFixtureOptions(args));
  assert.deepEqual(parseLocalFreezeFixtureOptions(['--fixture-only','--execute','--port=4193']),{execute:true,fixtureOnly:true,browserFixture:false,port:4193});
  const browser=parseLocalFreezeFixtureOptions(['--browser-fixture']);assert.equal(localFreezeFixturePlan(browser).mode,'plan');await assert.rejects(()=>runLocalFreezeFixture(browser),/fixture_execution_not_authorized/);
  assert.equal(localFreezeFixturePlan(parseLocalFreezeFixtureOptions(['--execute','--fixture-only','--browser-fixture'])).mode,'browser-fixture');
  await assert.rejects(()=>runLocalFreezeFixture(options),/fixture_execution_not_authorized/);
});
test('source staging uses a narrow allowlist excluding environment and all current volumes',()=>{
  for(const path of ['src/lib/db.ts','src/app/api/workbench/freeze/route.ts','public/icon.png','package.json','next.config.ts'])assert.equal(allowsFixtureSource(path),true,path);
  for(const path of ['.env','.env.local','src/.env','src/deep/.env.production','var/development-db/PG_VERSION','qa/key','data/legacy/private.json','tests/secret.ts','.next/server/chunk.js','.git/config','tsconfig.tsbuildinfo','src/../var/file','src//file'])assert.equal(allowsFixtureSource(path),false,path);
});
test('child deployment environment cannot inherit a real database, token, model or registry configuration',()=>{
  const env=localFreezeFixtureEnvironment({SystemRoot:'fixture-system',PATH:'fixture-path',DATABASE_URL:'REAL',WB_MASTER_KEY:'REAL',LOCAL_PGLITE_PATH:'REAL',OPENAI_API_KEY:'REAL',ADMIN_TOKEN:'REAL',HTTP_PROXY:'REAL',NODE_OPTIONS:'REAL',WORKBENCH_LEGACY_DIR:'REAL'},
    {project:'fixture-project',database:'fixture-db',media:'fixture-media',snapshots:'fixture-snapshots'},4192,'generated-fixture-only');
  assert.equal(env.SystemRoot,'fixture-system');assert.equal(env.WB_MASTER_KEY,'generated-fixture-only');assert.equal(env.LOCAL_PGLITE_PATH,'fixture-db');assert.equal(env.APP_URL,'http://localhost:4192');assert.equal(env.WB_WORKER_DISABLED,'1');assert.equal(env.WB_LOCAL_FREEZE_TRACKING,'1');
  for(const key of ['DATABASE_URL','OPENAI_API_KEY','ADMIN_TOKEN','HTTP_PROXY','NODE_OPTIONS','WORKBENCH_LEGACY_DIR'])assert.equal(env[key],undefined,key);
});
test('cleanup requires a marked OS temporary fixture and unlinks dependencies without touching their target',async()=>{
  const root=await mkdtemp(join(tmpdir(),'reader-local-freeze-runtime-')),external=await mkdtemp(join(tmpdir(),'reader-freeze-dependency-target-'));
  try{await writeFile(join(external,'preserve'),'fixture');await mkdir(join(root,'project'));
    await assert.rejects(()=>removeLocalFreezeFixtureRoot(root));await writeFile(join(root,'.reader-local-freeze-runtime-fixture'),'wrong\n');await assert.rejects(()=>removeLocalFreezeFixtureRoot(root));
    await writeFile(join(root,'.reader-local-freeze-runtime-fixture'),'reader-local-freeze-runtime-fixture-v1\n');
    await symlink(external,join(root,'project','node_modules'),process.platform==='win32'?'junction':'dir');
    assert.equal(isWithinFixture(root,join(root,'project')),true);assert.equal(isWithinFixture(root,root),false);assert.equal(isWithinFixture(root,external),false);
    await removeLocalFreezeFixtureRoot(root);await assert.rejects(()=>lstat(root),(error:NodeJS.ErrnoException)=>error.code==='ENOENT');assert.equal(await readFile(join(external,'preserve'),'utf8'),'fixture');
  }finally{await rm(root,{recursive:true,force:true});await rm(external,{recursive:true,force:true});}
});
test('physical Next dependency staging validates every owned link before deleting anything',async()=>{
  const root=await mkdtemp(join(tmpdir(),'reader-local-freeze-runtime-')),external=await mkdtemp(join(tmpdir(),'reader-freeze-dependency-target-')),modules=join(root,'project','node_modules'),link=join(modules,'react');
  try{await writeFile(join(root,'.reader-local-freeze-runtime-fixture'),'reader-local-freeze-runtime-fixture-v1\n');await mkdir(join(modules,'next'),{recursive:true});await writeFile(join(modules,'next','package.json'),'{}');
    await writeFile(join(external,'preserve'),'fixture');await symlink(external,link,process.platform==='win32'?'junction':'dir');await writeFile(join(modules,'.reader-fixture-dependencies'),JSON.stringify({label:'reader-local-freeze-runtime-fixture-v1',links:['react']}));
    await writeFile(join(modules,'unexpected'),'must block');await assert.rejects(()=>removeLocalFreezeFixtureRoot(root),/unsafe_fixture_dependencies/);assert.equal((await lstat(link)).isSymbolicLink(),true);assert.equal(await readFile(join(external,'preserve'),'utf8'),'fixture');
    await unlink(join(modules,'unexpected'));await removeLocalFreezeFixtureRoot(root);assert.equal(await readFile(join(external,'preserve'),'utf8'),'fixture');
  }finally{try{if((await lstat(link)).isSymbolicLink())await unlink(link);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}await rm(root,{recursive:true,force:true});await rm(external,{recursive:true,force:true});}
});
test('browser fixture credentials have a fixed private config path and cannot escape or overwrite a marked root',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'reader-local-freeze-runtime-')));
  const config:LocalFreezeBrowserConfig={format:'reader-local-freeze-browser-fixture/1',entryUrl:'http://localhost:4192',sourceId:'fixture-source',owner:{id:'fixture-owner',email:'fixture@example.invalid',password:'generated-fixture-password'},agent:{id:'fixture-agent',token:'generated-fixture-token'},masterKey:'generated-fixture-master',paths:{project:join(root,'project'),database:join(root,'project','var','database'),media:join(root,'project','var','media'),snapshots:join(root,'snapshots')}};
  try{await assert.rejects(()=>writeLocalFreezeBrowserConfig(root,config));await writeFile(join(root,'.reader-local-freeze-runtime-fixture'),'reader-local-freeze-runtime-fixture-v1\n');
    await assert.rejects(()=>writeLocalFreezeBrowserConfig(root,{...config,paths:{...config.paths,database:tmpdir()}}),/unsafe_fixture_config/);
    await assert.rejects(()=>writeLocalFreezeBrowserConfig(root,{...config,entryUrl:'https://reader.jintao.co.uk'}),/unsafe_fixture_config/);
    const path=await writeLocalFreezeBrowserConfig(root,config);assert.equal(path,join(root,'browser-fixture.json'));assert.deepEqual(JSON.parse(await readFile(path,'utf8')),config);if(process.platform!=='win32')assert.equal((await lstat(path)).mode&0o777,0o600);
    await assert.rejects(()=>writeLocalFreezeBrowserConfig(root,config),(error:NodeJS.ErrnoException)=>error.code==='EEXIST');await removeLocalFreezeFixtureRoot(root);
  }finally{await rm(root,{recursive:true,force:true});}
});
