import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {join,resolve} from 'node:path';

test('untrusted business backup across independent installations cannot restore input proof',{timeout:360000},async()=>{
  await mkdir(resolve('var'),{recursive:true});const root=await mkdtemp(resolve('var','metric-proof-cross-fixture-')),fixture=join(root,'synthetic-backup.json'),master=randomBytes(32).toString('hex');await writeFile(join(root,'.synthetic-fixture'),randomBytes(16).toString('hex')+'\n',{flag:'wx'});
  const run=promisify(execFile),base:NodeJS.ProcessEnv={...process.env,WB_MASTER_KEY:master,NODE_ENV:'test'};delete base.DATABASE_URL;delete base.WB_LOCAL_FREEZE_TRACKING;
  for(const phase of ['source','destination']){const env={...base,LOCAL_PGLITE_PATH:join(root,phase)};const result=await run(process.execPath,['--import','tsx',resolve('tests/helpers/metric-proof-cross-instance.mjs'),phase,fixture],{env,windowsHide:true,timeout:150000,maxBuffer:1024*1024});assert.equal(result.stderr,'');}
  const progress=await readFile(fixture+'.progress.log','utf8');for(const step of ['source-start','source-created','source-done','destination-start','destination-previewed','destination-restored','destination-declared','destination-done'])assert.ok(progress.includes(step),step);
});
