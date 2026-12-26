import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {parseRuntimeOptions,runtimePlan,assertRuntimeFixtureRoot} from '../scripts/verify-production-runtime.mjs';

test('production runtime verifier defaults to a non-executing plan and accepts no real database/media source',async()=>{
  assert.deepEqual(parseRuntimeOptions([]),{execute:false,pgBin:'',buildDir:'.next-verification'});
  for(const args of [['--execute'],['--execute','--pg-bin=relative'],['--database=postgres://production/db'],['--media=D:/private'],['--build-dir=../reader'],['--keep']])assert.throws(()=>parseRuntimeOptions(args));
  assert.equal(runtimePlan.productionDataUsed,false);assert.equal(runtimePlan.platformWrites,0);
  const run=promisify(execFile),result=await run(process.execPath,['scripts/verify-production-runtime.mjs'],{cwd:process.cwd(),windowsHide:true,timeout:10000,env:{...process.env,DATABASE_URL:'postgres://must-not-connect.invalid/private',WB_MEDIA_DIR:'D:/must-not-read-private-media'}});
  assert.equal(JSON.parse(result.stdout).mode,'plan-only');assert.equal(result.stderr,'');
});

test('runtime fixture cleanup requires its exact private temporary marker',async()=>{
  const root=await mkdtemp(join(tmpdir(),'reader-runtime-fixture-'));
  try{
    await assert.rejects(()=>assertRuntimeFixtureRoot(root));
    await writeFile(join(root,'.reader-runtime-fixture'),'reader-runtime-fixture-v1\n');
    assert.equal((await assertRuntimeFixtureRoot(root)).toLowerCase(),(await realpath(root)).toLowerCase());
    await writeFile(join(root,'.reader-runtime-fixture'),'different fixture');await assert.rejects(()=>assertRuntimeFixtureRoot(root));
    await assert.rejects(()=>assertRuntimeFixtureRoot(process.cwd()));
  }finally{await rm(root,{recursive:true,force:false});}
});
