import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {productionV2ImagePlan,parseProductionV2ImageOptions,productionV2ImageCases,productionV2Names,productionV2Phases,productionV2ContainerArgs,assertProductionV2Container,assertProductionV2ContainerNetworks,assertProductionV2Volume,assertProductionV2Network,assertProductionV2NetworkMembers,assertProductionV2Result,runProductionV2FixtureCommand} from '../scripts/verify-production-v2-image.mjs';

test('v2 image verification defaults to an inert plan and requires reviewed executable inputs',()=>{
  assert.equal(parseProductionV2ImageOptions([]).mode,'plan');assert.equal(productionV2ImagePlan.resourcesStarted,false);assert.equal(productionV2ImagePlan.productionReleaseReady,false);assert.equal(productionV2ImagePlan.productionContacted,false);assert.equal(productionV2ImageCases.length,4);
  for(const argv of [['--execute'],['--execute','--support-revision='+'a'.repeat(40)],['--plan','--execute'],['--unknown'],['--support-revision=bad']])assert.throws(()=>parseProductionV2ImageOptions(argv));
  const candidate='--candidate-evidence='+resolve('qa/synthetic-candidate.json'),revision='--support-revision='+'a'.repeat(40),image='--postgres-image=sha256:'+'b'.repeat(64);assert.throws(()=>parseProductionV2ImageOptions(['--execute',candidate,revision]));assert.throws(()=>parseProductionV2ImageOptions(['--execute',candidate,revision,'--postgres-image=postgres:16-alpine','--expected-pg-version=160014']));const valid=parseProductionV2ImageOptions(['--execute',candidate,revision,image,'--expected-pg-version=160014']);assert.equal(valid.postgresImage,'sha256:'+'b'.repeat(64));assert.equal(valid.expectedPgVersion,'160014');
});
test('actual container networks and named member snapshots reject unexpected attachments across lifecycle states',()=>{
  const names=productionV2Names('a'.repeat(24),'apply-after'),netId='b'.repeat(64),pgId='c'.repeat(64),runnerId='d'.repeat(64),otherId='e'.repeat(64),labels={'uk.co.jintao.reader.production-v2-fixture':names.id,'uk.co.jintao.reader.production-v2-fixture.case':names.caseKind};
  const configured={running:false,networks:{[names.network]:{NetworkID:'',EndpointID:''}}};
  assert.equal(assertProductionV2ContainerNetworks(configured,names,'runner',netId),true);
  assert.equal(assertProductionV2ContainerNetworks({running:false,networks:{}},names,'runner',netId),true);
  assert.equal(assertProductionV2ContainerNetworks({running:false,networks:null},names,'runner',netId),true);
  assert.equal(assertProductionV2ContainerNetworks({running:false,networks:{none:{}}},names,'init',netId),true);
  assert.throws(()=>assertProductionV2ContainerNetworks({running:false,networks:{[names.network]:{},bridge:{}}},names,'runner',netId));
  assert.throws(()=>assertProductionV2ContainerNetworks({running:false},names,'runner',netId));
  const running={running:true,networks:{[names.network]:{NetworkID:netId,EndpointID:'endpoint'}}};
  assert.equal(assertProductionV2ContainerNetworks(running,names,'pg',netId),true);
  assert.throws(()=>assertProductionV2ContainerNetworks({...running,networks:{}},names,'pg',netId));
  assert.throws(()=>assertProductionV2ContainerNetworks({...running,networks:{[names.network]:{NetworkID:otherId,EndpointID:'endpoint'}}},names,'pg',netId));
  assert.throws(()=>assertProductionV2ContainerNetworks({...running,networks:{[names.network]:{NetworkID:netId,EndpointID:''}}},names,'pg',netId));
  assert.throws(()=>assertProductionV2ContainerNetworks({...running,networks:{none:{},bridge:{}}},names,'init',netId));
  const net={Id:netId,Name:names.network,Driver:'bridge',Internal:true,Labels:labels,Containers:null};
  assert.equal(assertProductionV2NetworkMembers(net,names,netId,[]),true);
  const pg={id:pgId,name:names.pg},runner={id:runnerId,name:names.runner+'-1'},members={[pgId]:{Name:pg.name},[runnerId]:{Name:runner.name}};
  assert.equal(assertProductionV2NetworkMembers({...net,Containers:members},names,netId,[pg,runner]),true);
  assert.throws(()=>assertProductionV2NetworkMembers({...net,Containers:{...members,[otherId]:{Name:'outsider'}}},names,netId,[pg,runner]));
  assert.throws(()=>assertProductionV2NetworkMembers({...net,Containers:{[pgId]:{Name:'changed'},[runnerId]:{Name:runner.name}}},names,netId,[pg,runner]));
  assert.throws(()=>assertProductionV2NetworkMembers({...net,Containers:members},names,netId,[pg]));
  assert.throws(()=>assertProductionV2NetworkMembers({...net,Containers:undefined},names,netId,[]));
  assert.throws(()=>assertProductionV2NetworkMembers({...net,Containers:members},names,netId,[pg,pg]));
});
test('fixture input is held until the observation succeeds and failure cancels the child',async()=>{
  let observed=false;
  const program="let data='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>data+=x);process.stdin.on('end',()=>process.stdout.write(data));";
  const value=await runProductionV2FixtureCommand(process.execPath,['-e',program],{input:'synthetic',beforeInput:async()=>{observed=true;}});
  assert.equal(observed,true);assert.equal(value,'synthetic');
  const failure=Object.assign(new Error('observation failed'),{fixtureCode:'observation_failed'});
  await assert.rejects(runProductionV2FixtureCommand(process.execPath,['-e',program],{input:'synthetic',beforeInput:async()=>{throw failure;}}),error=>error===failure);
  await assert.rejects(runProductionV2FixtureCommand(process.execPath,['-e',"process.exit(0)"],{input:'synthetic',beforeInput:async signal=>{await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));}}));
});
test('fresh fixture resources are bounded, internally networked and never accept arbitrary mounts or images',()=>{
  const n=productionV2Names('a'.repeat(24),'apply-after'),image='sha256:'+'b'.repeat(64);assert.throws(()=>productionV2Names('../unsafe','apply-after'));assert.throws(()=>productionV2Names('a'.repeat(24),'bad'));
  const args=productionV2ContainerArgs(n,'runner',image,'console.log(1)',2);assert.ok(args.includes('--read-only')&&args.includes('--pull=never')&&args.includes('100:101')&&args.includes(n.network));assert.ok(!args.includes('--publish')&&!args.includes('--privileged')&&!args.includes('--env'));assert.ok(args.includes('type=volume,src='+n.state+',dst=/run/reader-release-state,volume-nocopy'));assert.ok(args.includes('type=volume,src='+n.media+',dst=/app/var/media,volume-nocopy'));assert.throws(()=>productionV2ContainerArgs({...n,state:'reader_reader_pg'},'runner',image,'x'));assert.throws(()=>productionV2ContainerArgs(n,'pg','postgres:latest'));
  const labels={'uk.co.jintao.reader.production-v2-fixture':n.id,'uk.co.jintao.reader.production-v2-fixture.case':n.caseKind},id='c'.repeat(64),info={id,name:'/'+n.runner+'-2',image,labels,user:'100:101',entrypoint:['node'],mounts:[{Type:'volume',Name:n.state,Destination:'/run/reader-release-state',RW:true},{Type:'volume',Name:n.media,Destination:'/app/var/media',RW:true}],tmpfs:{'/tmp':'rw,noexec,nosuid,size=67108864'},network:n.network,memory:536870912,memorySwap:536870912,cpuQuota:65000,cpuPeriod:100000,readOnly:true,ports:{}};
  assert.equal(assertProductionV2Container(info,n,'runner',image,id,2),true);for(const patch of [{id:'d'.repeat(64)},{network:'host'},{user:'0:0'},{readOnly:false},{memorySwap:-1},{mounts:[{Type:'bind',Name:n.state,Destination:'/run/reader-release-state',RW:true}]},{tmpfs:{'/tmp':'rw'}}])assert.throws(()=>assertProductionV2Container({...info,...patch},n,'runner',image,id,2));
  const volume={Name:n.state,Driver:'local',Scope:'local',Labels:labels,Options:null};assert.equal(assertProductionV2Volume(volume,n,'state'),true);assert.throws(()=>assertProductionV2Volume({...volume,Name:'reader_reader_pg'},n,'state'));assert.throws(()=>assertProductionV2Volume({...volume,Options:{device:'/etc'}},n,'state'));
  const net={Id:id,Name:n.network,Driver:'bridge',Internal:true,Labels:labels};assert.equal(assertProductionV2Network(net,n,id),true);assert.throws(()=>assertProductionV2Network({...net,Internal:false},n,id));
});
test('all four cases require correct lost-commit and reconciliation evidence',()=>{
  for(const kind of productionV2ImageCases){const names=productionV2Names('a'.repeat(24),kind),phases=productionV2Phases(kind),fault=kind.startsWith('prepare-')?'prepare':'apply';assert.ok(phases.includes(fault)&&phases.includes('native-media')&&phases.at(-1)==='reconcile');const native={ok:true,phase:'native-media',fixtureId:names.id,carry:{},nativeMediaAdapterVerified:true};assert.equal(assertProductionV2Result(native,names,'native-media'),true);assert.throws(()=>assertProductionV2Result({...native,nativeMediaAdapterVerified:false},names,'native-media'));const base={ok:true,phase:fault,fixtureId:names.id,carry:{},status:'unconfirmed',checkpointPresent:true};assert.equal(assertProductionV2Result(base,names,fault),true);assert.throws(()=>assertProductionV2Result({...base,checkpointPresent:false},names,fault));const status=kind.endsWith('-before')?'not-applied-verified':'applied-verified',checks={expectedStatus:true,publicTablesAndSequences:true,privateTables:true,priorRunnerAssertionSupplied:true,oldBackendAbsent:true,sourceAndTargetBound:true},rec={ok:true,phase:'reconcile',fixtureId:names.id,carry:{},status,checks};assert.equal(assertProductionV2Result(rec,names,'reconcile'),true);assert.throws(()=>assertProductionV2Result({...rec,status:'unconfirmed'},names,'reconcile'));assert.throws(()=>assertProductionV2Result({...rec,checks:{...checks,oldBackendAbsent:false}},names,'reconcile'));}
});
