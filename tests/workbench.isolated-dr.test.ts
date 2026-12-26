import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,realpath,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,basename} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {parseRecoveryOptions,mediaManifest,assertFixtureRoot,recoveryPlan} from '../scripts/verify-isolated-dr.mjs';

const execute=promisify(execFile);
async function fixture(operation:(root:string)=>Promise<void>){
  const root=await mkdtemp(join(tmpdir(),'reader-dr-fixture-'));
  try{await writeFile(join(root,'.reader-dr-fixture'),'reader-dr-fixture-v1\n');await operation(root);}
  finally{assert.equal(dirname(resolve(root)),resolve(tmpdir()));assert.ok(basename(root).startsWith('reader-dr-fixture-'));await rm(root,{recursive:true,force:false});}
}

test('DR CLI defaults to a plan and cannot accept production database/media paths',async()=>{
  assert.deepEqual(parseRecoveryOptions([]),{execute:false,keep:false,concurrency:false,pgBin:''});assert.equal(parseRecoveryOptions(['--concurrency']).execute,false);assert.equal(parseRecoveryOptions(['--concurrency']).concurrency,true);assert.equal(recoveryPlan.touchesExistingDatabase,false);
  for(const args of [['--execute'],['--execute','--pg-bin=relative'],['--database=postgres://production/db'],['--source-media=D:/real-media'],['--restore=D:/real-db']])assert.throws(()=>parseRecoveryOptions(args));
  const result=await execute(process.execPath,['scripts/verify-isolated-dr.mjs'],{cwd:process.cwd(),timeout:10000,windowsHide:true,env:{...process.env,DATABASE_URL:'postgres://must-not-connect.invalid/production',WB_MEDIA_DIR:'D:/must-not-read-real-media'}});
  const plan=JSON.parse(result.stdout);assert.equal(plan.mode,'plan-only');assert.equal(plan.touchesExistingMedia,false);assert.equal(result.stderr,'');
});

test('media backup manifest detects altered/missing originals and preserves nested byte evidence',async()=>fixture(async root=>{
  const original=join(root,'original'),restored=join(root,'restored');await mkdir(join(original,'nested'),{recursive:true});await mkdir(join(restored,'nested'),{recursive:true});
  const bytes=Buffer.from([0,1,2,255]);await writeFile(join(original,'nested','image.bin'),bytes);await writeFile(join(restored,'nested','image.bin'),bytes);
  const manifest=await mediaManifest(original);assert.deepEqual(manifest,await mediaManifest(restored));assert.equal(manifest[0].path,'nested/image.bin');assert.equal(manifest[0].size,4);assert.match(manifest[0].sha256,/^[a-f0-9]{64}$/);
  await writeFile(join(restored,'nested','image.bin'),Buffer.from([0,1,2,254]));assert.notDeepEqual(manifest,await mediaManifest(restored));
  await rm(join(restored,'nested','image.bin'));assert.notDeepEqual(manifest,await mediaManifest(restored));assert.deepEqual(await readFile(join(original,'nested','image.bin')),bytes);
}));

test('cleanup guard requires a marker in a freshly isolated OS temporary root',async()=>fixture(async root=>{
  assert.equal((await assertFixtureRoot(root)).toLowerCase(),(await realpath(root)).toLowerCase());
  await writeFile(join(root,'.reader-dr-fixture'),'wrong marker');await assert.rejects(()=>assertFixtureRoot(root),/marker/);
  await assert.rejects(()=>assertFixtureRoot(process.cwd()),/outside/);
}));

test('media backup rejects directory links instead of following another tree',async(t)=>fixture(async root=>{
  const media=join(root,'media'),outside=join(root,'outside');await mkdir(media);await mkdir(outside);await writeFile(join(outside,'not-a-media-original'),'fixture');
  try{await symlink(outside,join(media,'linked'),'junction');}catch(error){if(['EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code||'')){t.skip('Host policy cannot create a test link.');return;}throw error;}
  await assert.rejects(()=>mediaManifest(media),/Symlinks/);
}));
