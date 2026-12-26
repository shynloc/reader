import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {parseHandoffOptions,handoffNames,assertHandoffVolume,assertHandoffNetwork,assertHandoffNetworkUsers,assertHandoffContainer,assertExclusiveVolumeUsers,createHandoffGuard,POSTGRES_IMAGE} from '../scripts/verify-pg-volume-handoff.mjs';

const id='a'.repeat(24),image=POSTGRES_IMAGE,names=handoffNames(id),containerId='b'.repeat(64),netId='c'.repeat(64);
const label='uk.co.jintao.reader.pg-handoff-fixture';
const volume={Name:names.volume,Driver:'local',Scope:'local',Labels:{[label]:id},Options:null};
const network={Name:names.originalNetwork,Id:netId,Driver:'bridge',Internal:true,Labels:{[label]:id}};
const container={id:containerId,name:'/'+names.original,image,labels:{[label]:id},running:false,exit:0,oom:false,network:names.originalNetwork,networks:{},entrypoint:['sh'],privileged:false,binds:null,devices:[],deviceRequests:null,restart:'no',ports:{},mounts:[{Type:'volume',Name:names.volume,Destination:'/var/lib/postgresql/data',RW:true}],memory:268435456,memorySwap:268435456,cpuQuota:35000,cpuPeriod:100000};

test('handoff default is inert and refuses all target or image overrides',()=>{
  assert.deepEqual(parseHandoffOptions([]),{mode:'plan'});assert.deepEqual(parseHandoffOptions(['--execute']),{mode:'execute'});
  for(const args of [['--host=production'],['--image='+image],['--volume='+names.volume],['--execute','--plan'],['--network=reader_reader_net']])assert.throws(()=>parseHandoffOptions(args));
  const plan=JSON.parse(execFileSync(process.execPath,['scripts/verify-pg-volume-handoff.mjs'],{encoding:'utf8'}));assert.equal(plan.resourcesStarted,false);assert.equal(plan.productionContacted,false);assert.equal(plan.continuousGateProven,false);
});
test('only a unique labeled local volume and internal network pass',()=>{
  assert.equal(assertHandoffVolume(volume,names),true);assert.equal(assertHandoffNetwork(network,names,'original',netId),true);
  assert.equal(assertHandoffNetworkUsers({Containers:{[containerId]:{}}},containerId),true);assert.throws(()=>assertHandoffNetworkUsers({Containers:{[containerId]:{},['e'.repeat(64)]:{}}},containerId));assert.throws(()=>assertHandoffNetworkUsers({Containers:{[containerId]:{}}},null));
  for(const change of [{Name:'reader_reader_pg'},{Driver:'nfs'},{Labels:{}},{Options:{device:'/private'}}])assert.throws(()=>assertHandoffVolume({...volume,...change},names));
  for(const change of [{Id:'d'.repeat(64)},{Internal:false},{Name:'reader_reader_net'},{Labels:{}}])assert.throws(()=>assertHandoffNetwork({...network,...change},names,'original',netId));
});
test('container and volume-user checks reject substituted, additional and running competitors',()=>{
  assert.equal(assertHandoffContainer(container,names,'original',containerId),true);assert.equal(assertExclusiveVolumeUsers([container],names,containerId),true);
  for(const change of [{id:'e'.repeat(64)},{image:'sha256:'+'0'.repeat(64)},{labels:{}},{restart:'always'},{ports:{'5432/tcp':[{}]}},{privileged:true},{entrypoint:['/bin/sh','-c']},{running:true,networks:{untrusted:{}}},{mounts:[...container.mounts,{Type:'bind',Destination:'/other',RW:true}]}])assert.throws(()=>assertHandoffContainer({...container,...change},names,'original',containerId));
  assert.throws(()=>assertExclusiveVolumeUsers([container,{...container,id:'f'.repeat(64),running:false}],names,containerId));
  assert.throws(()=>assertExclusiveVolumeUsers([{...container,id:'f'.repeat(64),running:true}],names,containerId));
  assert.throws(()=>assertExclusiveVolumeUsers([container],names,null));assert.equal(assertExclusiveVolumeUsers([],names,null),true);
});
test('one in-process handoff attempt cannot overlap or be retried after failure',async()=>{
  const guard=createHandoffGuard();let release!:()=>void;const pending=guard.run(()=>new Promise<void>(resolve=>{release=resolve;}));await assert.rejects(guard.run(async()=>{}));release();await pending;await assert.rejects(guard.run(async()=>{}));
  const failed=createHandoffGuard();await assert.rejects(failed.run(async()=>{throw Error('fixture failure');}));await assert.rejects(failed.run(async()=>{}));
});
