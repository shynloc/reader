/* Independent synthetic child process. No endpoints, credentials or real DB calls. */
const Module=require('node:module');
const root='../../src/lib/workbench/';
function substitute(name,exports){const path=require.resolve(root+name+'.ts');const stub=new Module(path);stub.filename=path;stub.loaded=true;stub.exports=exports;require.cache[path]=stub;return stub;}
let first=0,second=0;
substitute('production-maintenance-gate',{async openProductionMaintenanceGate(){return {};},async assertProductionMaintenanceGate(){}});
substitute('production-host-attestation',{getVerifiedProductionHostBinding(){return {facts:{sourceCapabilityFingerprint:'synthetic',pgHost:'postgres',pgPort:5432,pgDatabase:'reader',pgRole:'reader'}};}});
substitute('private-release-authority',{getPrivateReleaseSource(){return {review:{}};},privateReleaseFingerprint(){return 'synthetic';}});
substitute('private-release-production-state',{async assertProductionStoreBinding(){}});
substitute('private-migration-packet',{});
substitute('private-release-production-inventory',{});
const native=substitute('private-release-production-native',{nativeProductionTargetRuntime:Object.freeze({async connect(){first++;throw Error('synthetic');},async inspectMedia(){throw Error('unexpected');}})});
const target=require(root+'private-release-production-target.ts');
native.exports.nativeProductionTargetRuntime=Object.freeze({async connect(){second++;throw Error('unexpected');},async inspectMedia(){throw Error('unexpected');}});
target.createProductionReleaseTarget({source:{fingerprint:'synthetic'},hostBinding:{},stateStore:{},password:'synthetic-password-long'}).then(()=>process.exitCode=1,error=>{if(error.code!=='production_connection_failed'||first!==1||second!==0)process.exitCode=1;process.stdout.write(JSON.stringify({first,second,code:error.code}));});
