import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fixedObservationRequests as requests,observeSyntheticProductionHost,syntheticLocalObservationAdapter,parseProductionHostObservationOptions,productionHostObservationPlan} from '../scripts/production-host-observation.mjs';

const ids={pg:'a'.repeat(64),web:'b'.repeat(64),network:'c'.repeat(64),pgImage:'sha256:'+'d'.repeat(64),webImage:'sha256:'+'e'.repeat(64)};
const pins={daemon:'SYNTHETIC-DAEMON',postgres:ids.pg,web:ids.web,network:ids.network};
const pinArgs=['--observe-local-read-only',`--expected-daemon=${pins.daemon}`,`--expected-postgres=${pins.postgres}`,`--expected-web=${pins.web}`,`--expected-network=${pins.network}`];
function fixture(){return {daemon:'SYNTHETIC-DAEMON',postgres:{id:ids.pg,name:'/reader-postgres-1',image:ids.pgImage,running:true,health:'healthy',project:'reader',service:'postgres',networkId:ids.network},web:{id:ids.web,name:'/reader-web-1',image:ids.webImage,running:true,health:null,project:'reader',service:'web',networkId:ids.network},network:{id:ids.network,driver:'bridge',members:[{id:ids.web,name:'reader-web-1'},{id:ids.pg,name:'reader-postgres-1'}]},database:{database_name:'reader',database_oid:'16384',system_identifier:'7667543954042888225',server_version:'160014',role:'reader',postmaster_start:'1700000000000000'}};}
function driver(value=fixture(),change?:(name:string,count:number,item:any)=>any){const calls:string[]=[],counts:Record<string,number>={};return {calls,adapter:{now:()=>1700000000000,async read(request:unknown){const name=Object.keys(requests).find(key=>requests[key as keyof typeof requests]===request);assert.ok(name,'only exact fixed request objects are accepted');calls.push(name);counts[name]=(counts[name]||0)+1;const item=structuredClone(value[name as keyof typeof value]);return change?change(name,counts[name],item):item;}}};}

test('the default CLI mode is inert and custom inputs are refused',()=>{
  for(const args of [['--execute'],['--collect'],['--host=x'],['--plan','--plan'],['--input=x'],['--sql=SELECT'],['--observe-local-read-only'],[...pinArgs.slice(0,4),pinArgs[1]], [...pinArgs,'--host=remote']])assert.throws(()=>parseProductionHostObservationOptions(args));
  const out=JSON.parse(execFileSync(process.execPath,['scripts/production-host-observation.mjs'],{encoding:'utf8',env:{...process.env,DB_PASSWORD:'PRIVATE_TEST_VALUE'}}));
  assert.equal(out.mode,'plan');assert.equal(out.hostContacted,false);assert.equal(out.productionCapabilityGranted,false);assert.equal(out.productionReleaseReady,false);assert.equal(JSON.stringify(out).includes('PRIVATE_TEST_VALUE'),false);assert.equal(productionHostObservationPlan.mode,'plan');assert.deepEqual(parseProductionHostObservationOptions(pinArgs),{mode:'local',pins});
});

test('synthetic observation uses only pinned commands and fixed read-only SQL and is never proof',async()=>{
  const d=driver(),result=await observeSyntheticProductionHost(d.adapter);
  assert.deepEqual(d.calls,['daemon','postgres','web','network','database','database','postgres','web','network','daemon']);
  assert.equal(result.source,'synthetic-adapter-only');assert.equal(result.provenanceVerified,false);assert.equal(result.freshnessVerified,false);assert.equal(result.hostSignatureVerified,false);assert.equal(result.productionCapabilityGranted,false);assert.equal(result.productionReleaseReady,false);
  assert.equal(result.pgContainerId,ids.pg);assert.equal(result.pgDatabase,'reader');assert.equal(result.pgServerVersion,'160014');
  assert.equal(requests.database.transaction,'REPEATABLE READ READ ONLY');assert.equal(requests.database.host,'/var/run/postgresql');assert.equal(requests.database.port,5432);assert.equal(requests.database.database,'reader');assert.equal(requests.database.role,'reader');assert.match(requests.database.sql,/^SELECT /);assert.doesNotMatch(requests.database.sql,/;|\b(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|COPY)\b/i);
  const commandText=JSON.stringify(requests);assert.doesNotMatch(commandText,/\.Config\.Env|\.Env\b|\.Mounts\b|password|secret|token|credential|docker\.sock|json \.Containers/i);assert.equal(Object.isFrozen(requests.database),true);assert.equal(Object.isFrozen(requests.postgres.args),true);
});

test('changed daemon, container, network, database identity or observation clock fail closed',async()=>{
  for(const field of ['daemon','postgres','web','network','database']){
    const d=driver(fixture(),(name,n,value)=>{if(name!==field||n!==2)return value;if(name==='daemon')return 'ANOTHER';if(name==='database')return {...value,system_identifier:'123'};if(name==='network')return {...value,id:'f'.repeat(64)};return {...value,id:'f'.repeat(64)};});
    await assert.rejects(observeSyntheticProductionHost(d.adapter),{code:'observation_refused'},field);
  }
  const d=driver();let tick=0;d.adapter.now=()=>tick++?1700000120001:1700000000000;await assert.rejects(observeSyntheticProductionHost(d.adapter),{code:'observation_refused'});
});

test('independently supplied expected identities only restrict collection, before database access',async()=>{
  const d=driver();const result=await observeSyntheticProductionHost(d.adapter,pins);assert.equal(result.productionCapabilityGranted,false);assert.equal(result.provenanceVerified,false);
  for(const field of ['daemon','postgres','web','network']){const bad={...pins,[field]:field==='daemon'?'OTHER':'f'.repeat(64)},testDriver=driver();await assert.rejects(observeSyntheticProductionHost(testDriver.adapter,bad),{code:'observation_refused'});assert.equal(testDriver.calls.includes('database'),false);}
});

test('unhealthy postgres, wrong compose identity, DB role, network and unknown members are rejected',async()=>{
  for(const mutate of [
    (x:any)=>{x.postgres.health='unhealthy';},(x:any)=>{x.postgres.project='other';},(x:any)=>{x.database.role='admin';},(x:any)=>{x.web.networkId='f'.repeat(64);},(x:any)=>{x.network.members[0].id=x.network.members[1].id;},(x:any)=>{x.network.members.push({id:'f'.repeat(64),name:'unknown'});},(x:any)=>{x.postgres.env='PRIVATE';}
  ]){const x=fixture();mutate(x);await assert.rejects(observeSyntheticProductionHost(driver(x).adapter),{code:'observation_refused'});}
});

test('getter, proxy, sparse member and adapter errors are refused without leaking values',async()=>{
  const secret='PRIVATE_FIXTURE_DO_NOT_EMIT';
  for(const change of [
    (name:string,_n:number,item:any)=>name==='postgres'?Object.defineProperty(item,'id',{get(){throw Error(secret);},enumerable:true}):item,
    (name:string,_n:number,item:any)=>name==='database'?new Proxy(item,{}):item,
    (name:string,_n:number,item:any)=>name==='network'?{...item,members:new Array(2)}:item,
    ()=>{throw Error(secret);}
  ]){try{await observeSyntheticProductionHost(driver(fixture(),change).adapter);assert.fail('must reject');}catch(error){assert.equal((error as any).code,'observation_refused');assert.doesNotMatch(String(error),/PRIVATE_FIXTURE_DO_NOT_EMIT/);}}
});

test('network membership is canonical regardless of list order',async()=>{
  const first=fixture(),second=fixture();second.network.members.reverse();
  const a=await observeSyntheticProductionHost(driver(first).adapter),b=await observeSyntheticProductionHost(driver(second).adapter);assert.equal(a.syntheticNetworkMembershipSha256,b.syntheticNetworkMembershipSha256);assert.equal('networkMembershipSha256' in a,false);
});

function nativeFixture(mutator?:(kind:string,count:number,text:string)=>string){
  const x=fixture(),calls:string[][]=[],counts:Record<string,number>={};
  const c=(v:any)=>[v.id,v.name,v.image,v.running,v.health,v.project,v.service,v.networkId].map(item=>JSON.stringify(item)).join('\t')+'\n';
  const n=()=>[JSON.stringify(x.network.id),JSON.stringify(x.network.driver),...x.network.members.flatMap(v=>[JSON.stringify(v.id),JSON.stringify(v.name)])].join('\t')+'\n';
  const database=()=>Object.values(x.database).join('\t')+'\n';
  return {calls,execute:async(args:string[])=>{calls.push(args);assert.deepEqual(args.slice(0,4),['--host','unix:///var/run/docker.sock','--config','/dev/null']);const rest=args.slice(4);let kind='',text='';if(JSON.stringify(rest)===JSON.stringify(requests.daemon.args)){kind='daemon';text=x.daemon+'\n';}else if(JSON.stringify(rest)===JSON.stringify(requests.postgres.args)){kind='postgres';text=c(x.postgres);}else if(JSON.stringify(rest)===JSON.stringify(requests.web.args)){kind='web';text=c(x.web);}else if(JSON.stringify(rest)===JSON.stringify(requests.network.args)){kind='network';text=n();}else{kind='database';assert.deepEqual(rest,['exec',ids.pg,'/usr/bin/env','-i','PATH=/usr/local/bin:/usr/bin:/bin','HOME=/dev/null','LANG=C','LC_ALL=C','PGPASSFILE=/dev/null/pgpass','PGCONNECT_TIMEOUT=3','/usr/local/bin/psql','-X','-q','-t','-A','-F','\t','-v','ON_ERROR_STOP=1','-h','/var/run/postgresql','-p','5432','-U','reader','-d','reader','-c',`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL search_path = pg_catalog; ${requests.database.sql}; COMMIT;`]);text=database();}counts[kind]=(counts[kind]||0)+1;return mutator?mutator(kind,counts[kind],text):text;}};
}

test('mocked local adapter uses only fixed socket, selectors and previously observed immutable database container',async()=>{
  const fixture=nativeFixture(),result=await observeSyntheticProductionHost(syntheticLocalObservationAdapter(fixture.execute,()=>1700000000000));
  assert.equal(result.pgContainerId,ids.pg);assert.equal(result.productionCapabilityGranted,false);assert.equal(fixture.calls.length,10);
  const source=readFileSync('scripts/production-host-observation.mjs','utf8');assert.match(source,/spawn\('\/usr\/bin\/docker',args,\{shell:false/);assert.match(source,/DOCKER_CONFIG:'\/dev\/null'/);assert.match(source,/setTimeout\(stop,10000\)/);assert.doesNotMatch(source,/process\.env|execSync|shell:true/);
});

test('mocked raw CLI output injection, drift and command errors fail without exposing output',async()=>{
  const secret='PRIVATE_MOCK_OUTPUT';
  const alterations=[
    (kind:string,n:number,text:string)=>kind==='database'&&n===2?text.replace('7667543954042888225','42'):text,
    (kind:string,_n:number,text:string)=>kind==='network'?text+secret:text,
    (kind:string,_n:number,text:string)=>kind==='postgres'?text.replace(ids.pg,secret):text,
    ()=>{throw Error(secret);}
  ];
  for(const change of alterations){const f=nativeFixture(change);try{await observeSyntheticProductionHost(syntheticLocalObservationAdapter(f.execute,()=>1700000000000));assert.fail('must refuse');}catch(error){assert.equal((error as any).code,'observation_refused');assert.doesNotMatch(String(error),/PRIVATE_MOCK_OUTPUT/);}}
});
