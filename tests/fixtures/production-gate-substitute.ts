/** TEST PROCESS ONLY: installed before loading the target module. It is never part
 * of the application or release bundle and does not establish a physical fence. */
import Module, {createRequire} from 'node:module';

const req=createRequire(__filename),path=req.resolve('../../src/lib/workbench/production-maintenance-gate.ts');
const held=new WeakSet<object>();
export const fixtureGateControl={available:true,assertions:0,rejectAt:0,openCalls:0,reset(){this.available=true;this.assertions=0;this.rejectAt=0;this.openCalls=0;}};
const substitute=new Module(path);substitute.filename=path;substitute.loaded=true;
substitute.exports={
  async openProductionMaintenanceGate(){fixtureGateControl.openCalls++;if(!fixtureGateControl.available)throw new Error('Synthetic gate unavailable');const value=Object.freeze({fixture:true});held.add(value);return value;},
  async assertProductionMaintenanceGate(value:object){fixtureGateControl.assertions++;if(!held.has(value)||!fixtureGateControl.available||fixtureGateControl.rejectAt===fixtureGateControl.assertions)throw new Error('Synthetic gate unavailable');},
};
req.cache[path]=substitute;

// TEST PROCESS ONLY: this module cache entry is never in the release bundle.
const runtimePath=req.resolve('../../src/lib/workbench/private-release-production-native.ts');
type FixtureRuntime=import('../../src/lib/workbench/private-release-production-native').ProductionTargetRuntime;
let fixtureRuntime:FixtureRuntime|undefined;
export const fixtureRuntimeControl={set(runtime:FixtureRuntime){fixtureRuntime=runtime;},reset(){fixtureRuntime=undefined;}};
const runtimeSubstitute=new Module(runtimePath);runtimeSubstitute.filename=runtimePath;runtimeSubstitute.loaded=true;
runtimeSubstitute.exports={nativeProductionTargetRuntime:Object.freeze({
  async connect(options:Parameters<FixtureRuntime['connect']>[0]){if(!fixtureRuntime)throw new Error('Synthetic runtime unavailable');return fixtureRuntime.connect(options);},
  async inspectMedia(){if(!fixtureRuntime)throw new Error('Synthetic runtime unavailable');return fixtureRuntime.inspectMedia();},
})};
req.cache[runtimePath]=runtimeSubstitute;
