import {fixtureGateControl,fixtureRuntimeControl} from './fixtures/production-gate-substitute';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createProductionReleaseTarget} from '../src/lib/workbench/private-release-production-target';

test('even with a synthetic open gate, native target rejects extra args and hostile options without I/O',async()=>{
  fixtureGateControl.reset();let reads=0,connections=0,media=0;
  fixtureRuntimeControl.set({async connect(){connections++;throw Error('unexpected connect');},async inspectMedia(){media++;throw Error('unexpected media');}});
  const poison=new Proxy({},{get(){reads++;throw Error('unexpected read');},getPrototypeOf(){reads++;throw Error('unexpected prototype');},ownKeys(){reads++;throw Error('unexpected keys');}});
  const extra={async connect(){connections++;throw Error('unexpected injected connect');}};
  await assert.rejects(Reflect.apply(createProductionReleaseTarget,undefined,[poison,extra]),{code:'production_capability_required'});
  await assert.rejects(createProductionReleaseTarget(poison as never),{code:'production_capability_required'});
  const hostile={source:undefined,hostBinding:undefined,stateStore:undefined,get password(){reads++;throw Error('unexpected getter');}};
  await assert.rejects(createProductionReleaseTarget(hostile as never),{code:'production_capability_required'});
  await assert.rejects(createProductionReleaseTarget({source:undefined,hostBinding:undefined,stateStore:undefined,password:'synthetic',extra:true} as never),{code:'production_capability_required'});
  assert.equal(reads,0);assert.equal(connections,0);assert.equal(media,0);
});

test('changing CommonJS exports after target load cannot replace its native dependency',()=>{
  const result=spawnSync(process.execPath,['--import','tsx','tests/fixtures/production-target-runtime-snapshot.cjs'],{encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),{first:1,second:0,code:'production_connection_failed'});
});
