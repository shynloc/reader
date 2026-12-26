import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const run=promisify(execFile);
test('PG16 verifier refuses non-fixture connection parameters before any DB access and does not echo secrets',async()=>{
  const root=mkdtempSync(join(tmpdir(),'reader-dr-guard-'));writeFileSync(join(root,'.reader-dr-fixture'),'fixture only');
  const baseline={...process.env,DATABASE_URL:'postgresql://fixture:DO_NOT_ECHO_PASSWORD@127.0.0.1:1/reader_fixture_concurrency',LOCAL_PGLITE_PATH:'',WB_MASTER_KEY:'DO_NOT_ECHO_MASTER_KEY_'.repeat(3),WB_PG16_FIXTURE_ONLY:'1',DR_FIXTURE_ROOT:root};
  const invalid=[{WB_PG16_FIXTURE_ONLY:'0'},{DATABASE_URL:'postgresql://fixture:DO_NOT_ECHO_PASSWORD@example.test/reader_fixture_concurrency'},{DATABASE_URL:'postgresql://fixture:DO_NOT_ECHO_PASSWORD@127.0.0.1/reader_production'},{DATABASE_URL:baseline.DATABASE_URL+'?host=example.test'},{LOCAL_PGLITE_PATH:root},{DR_FIXTURE_ROOT:join(root,'missing-marker')}];
  for(const change of invalid)await assert.rejects(()=>run(process.execPath,['--import','tsx','scripts/verify-pg16-concurrency.ts'],{cwd:process.cwd(),env:{...baseline,...change},windowsHide:true,timeout:10_000}),error=>{const result=error as Error&{stdout:string;stderr:string;code:number};assert.equal(result.code,1);assert.equal(result.stdout,'');assert.deepEqual(JSON.parse(result.stderr.trim()),{ok:false,code:'fixture_guard_refused',phase:'fixture_guard'});assert.doesNotMatch(result.stderr,/DO_NOT_ECHO|postgresql|MASTER_KEY/);return true;});
});
