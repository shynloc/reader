import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openProductionMaintenanceGate,assertProductionMaintenanceGate,ProductionMaintenanceGateError} from '../src/lib/workbench/production-maintenance-gate';
import {createProductionReleaseTarget} from '../src/lib/workbench/private-release-production-target';

test('unconfigured production gate fails without reading input, filesystem, network or environment',async()=>{
  await assert.rejects(openProductionMaintenanceGate(),{code:'maintenance_gate_unconfigured'});
  const poison=new Proxy({},{get(){throw Error('must not read input');}});
  await assert.rejects(assertProductionMaintenanceGate(poison as never,poison as never),{code:'maintenance_gate_unconfigured'});
  assert.deepEqual(new ProductionMaintenanceGateError().toJSON(),{code:'maintenance_gate_unconfigured'});
});

test('unconfigured gate rejects even extra arguments before reading input or connecting',async()=>{
  let accessed=0,connected=0;
  const options=new Proxy({},{get(){accessed++;throw Error('untrusted input accessed');}});
  const runtime={async connect(){connected++;throw Error('must not connect');},async inspectMedia(){throw Error('must not inspect');}};
  await assert.rejects(createProductionReleaseTarget(options as never),{code:'maintenance_gate_unconfigured'});
  await assert.rejects(Reflect.apply(createProductionReleaseTarget,undefined,[options,runtime]),{code:'maintenance_gate_unconfigured'});
  assert.equal(accessed,0);assert.equal(connected,0);
});
