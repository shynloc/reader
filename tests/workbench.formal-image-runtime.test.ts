import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,realpath,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {formalImageIdentity,formalImageRuntimePlan,parseFormalRuntimeOptions,formalFixtureNames,assertFormalImage,formalRuntimeEnvironment,assertFormalOwnedContainer,assertFormalOwnedAux,assertFormalRuntimeRoot,formalRuntimeFailureCode,formalContainerArguments,formalMissingDockerResource} from '../scripts/verify-formal-image-runtime.mjs';

const fixtureId='a1234567890bcdef12345678',names=formalFixtureNames(fixtureId),label='uk.co.jintao.reader.formal-runtime-fixture';
const pgImage='sha256:'+'b'.repeat(64);
function candidate(){return {id:formalImageIdentity.id,os:'linux',arch:'amd64',user:'nextjs',labels:{'org.opencontainers.image.revision':formalImageIdentity.commit,'uk.co.jintao.reader.formal.fixture':formalImageIdentity.buildFixture,'uk.co.jintao.reader.source-context-sha256':formalImageIdentity.sourceSha}};}
function web(){return {name:'/'+names.web,image:formalImageIdentity.id,labels:{[label]:fixtureId},user:'nextjs',network:names.network,mounts:[{Type:'volume',Name:names.mediaVolume,Destination:'/app/var/media',RW:true}]};}

test('formal image verifier defaults to plan without Docker or credential use',async()=>{
  assert.deepEqual(parseFormalRuntimeOptions([]),{mode:'plan',image:'',port:5589});
  assert.equal(parseFormalRuntimeOptions(['--execute','--image='+formalImageIdentity.id,'--port=5590']).mode,'execute');
  for(const args of [['--execute'],['--execute','--image=reader:latest'],['--plan','--execute'],['--port=5588'],['--port=443'],['--context=default'],['--env=.env'],['--database=postgres://production'],['--media=var/media'],['--keep'],['--image=sha256:'+'a'.repeat(64)]])assert.throws(()=>parseFormalRuntimeOptions(args));
  assert.equal(formalImageRuntimePlan.productionContacted,false);assert.equal(formalImageRuntimePlan.resourcesStarted,false);assert.equal(formalImageRuntimePlan.rebuild,false);
  const result=await promisify(execFile)(process.execPath,['scripts/verify-formal-image-runtime.mjs'],{cwd:process.cwd(),timeout:15000,windowsHide:true,env:{...process.env,DOCKER_HOST:'tcp://must-not-connect.invalid:2375',DATABASE_URL:'postgres://private-do-not-connect',WB_MASTER_KEY:'not-inherited',WB_MEDIA_DIR:'D:/must-not-read'}});
  const plan=JSON.parse(result.stdout);assert.equal(plan.mode,'plan-only');assert.equal(plan.image,formalImageIdentity.id);assert.equal(result.stderr,'');assert.equal(result.stdout.includes('not-inherited'),false);
});

test('formal image gate requires exact immutable ID, source labels and default nextjs',()=>{
  assert.equal(assertFormalImage(candidate()),true);
  for(const patch of [{id:'sha256:'+'c'.repeat(64)},{os:'windows'},{arch:'arm64'},{user:'1000:1000'},{labels:{}},{labels:{...candidate().labels,'org.opencontainers.image.revision':'another-source'}}])assert.throws(()=>assertFormalImage({...candidate(),...patch}));
});

test('container deletion refuses production names, other images, binds and wrong volumes',()=>{
  assert.equal(assertFormalOwnedContainer(names,names.web,web(),pgImage),true);
  for(const patch of [{name:'/reader-web-1'},{image:pgImage},{labels:{}},{user:'1000:1000'},{network:'reader_reader_net'},{mounts:[{Type:'bind',Name:names.mediaVolume,Destination:'/app/var/media',RW:true}]},{mounts:[{Type:'volume',Name:'reader_reader_media',Destination:'/app/var/media',RW:true}]}])assert.throws(()=>assertFormalOwnedContainer(names,names.web,{...web(),...patch},pgImage));
  assert.throws(()=>assertFormalOwnedContainer(names,'reader-web-1',web(),pgImage));
  assert.throws(()=>assertFormalOwnedContainer({...names,web:'reader-web-1'},'reader-web-1',web(),pgImage));
  const pg={name:'/'+names.pg,image:pgImage,labels:{[label]:fixtureId},user:'',network:names.network,mounts:[{Type:'volume',Name:names.pgVolume,Destination:'/var/lib/postgresql/data',RW:true}]};
  assert.equal(assertFormalOwnedContainer(names,names.pg,pg,pgImage),true);assert.throws(()=>assertFormalOwnedContainer(names,names.pg,{...pg,image:formalImageIdentity.id},pgImage));
});

test('network and volume deletion require exact fresh names and fixture labels',()=>{
  for(const [kind,name]of [['network',names.network],['volume',names.mediaVolume],['volume',names.pgVolume]])assert.equal(assertFormalOwnedAux(names,kind,name,{name,labels:{[label]:fixtureId}}),true);
  assert.throws(()=>assertFormalOwnedAux(names,'volume','reader_reader_pg',{name:'reader_reader_pg',labels:{[label]:fixtureId}}));
  assert.throws(()=>assertFormalOwnedAux(names,'network',names.network,{name:names.network,labels:{[label]:'f'.repeat(24)}}));
  assert.throws(()=>formalFixtureNames('../../production'));
});

test('runtime commands never bind source or override image user and have serial 768MiB/1CPU caps',()=>{
  assert.equal(formalImageRuntimePlan.limits.postgres.memoryMiB+formalImageRuntimePlan.limits.web.memoryMiB,768);assert.equal(formalImageRuntimePlan.limits.postgres.cpu+formalImageRuntimePlan.limits.web.cpu,1);
  for(const kind of ['pg','web','migrate']){
    const args=formalContainerArguments(names,kind,kind==='pg'?pgImage:formalImageIdentity.id,'C:/fixture/owned.env',5589);
    assert.ok(args.includes('--pull=never'));assert.equal(args.includes('--user'),false);assert.equal(args.some(x=>x.includes('type=bind')),false);
    assert.equal(args[args.indexOf('--memory')+1],args[args.indexOf('--memory-swap')+1]);assert.equal(args[args.indexOf('--cpu-period')+1],'100000');
    assert.equal(args[args.indexOf('--cpu-quota')+1],kind==='pg'?'35000':'65000');
    if(kind==='web')assert.ok(args.includes('127.0.0.1:5589:3000'));else assert.equal(args.includes('--publish'),false);
  }
  assert.throws(()=>formalContainerArguments({...names,pg:'reader-postgres-1'},'pg',pgImage,'/tmp/env',5589));
  assert.throws(()=>formalContainerArguments(names,'web','reader:latest','/tmp/env',5589));
});

test('only noncredential loopback proxy metadata can enter clean command environment',()=>{
  const env=formalRuntimeEnvironment({PATH:'system-path',SystemRoot:'C:/Windows',ProgramData:'C:/ProgramData',ALLUSERSPROFILE:'C:/ProgramData',HTTP_PROXY:'http://127.0.0.1:7890',HTTPS_PROXY:'http://user:secret@127.0.0.1:7890',ALL_PROXY:'http://outside.invalid:1234',DOCKER_CONFIG:'actual-auth-config',DOCKER_AUTH_CONFIG:'actual-registry-secret',DOCKER_HOST:'tcp://production',DATABASE_URL:'actual-db',ADMIN_TOKEN:'secret',WB_MASTER_KEY:'secret',OPENAI_API_KEY:'secret',WB_MEDIA_DIR:'actual-media'});
  assert.equal(env.HTTP_PROXY,'http://127.0.0.1:7890');assert.equal(env.HTTPS_PROXY,undefined);assert.equal(env.ALL_PROXY,undefined);assert.equal(env.ProgramData,'C:/ProgramData');
  for(const key of ['DOCKER_CONFIG','DOCKER_AUTH_CONFIG','DOCKER_HOST','DATABASE_URL','ADMIN_TOKEN','WB_MASTER_KEY','OPENAI_API_KEY','WB_MEDIA_DIR'])assert.equal(env[key],undefined);
  assert.equal(formalRuntimeEnvironment({HTTP_PROXY:'http://outside.invalid:7890'}).HTTP_PROXY,undefined);
});

test('temporary cleanup requires an exact OS-temp parent and matching regular marker',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),names.prefix+'-')));try{
    await writeFile(join(root,'.reader-formal-runtime-marker'),fixtureId+'\n');assert.equal(await assertFormalRuntimeRoot(root,fixtureId),root);
    await writeFile(join(root,'.reader-formal-runtime-marker'),'another fixture\n');await assert.rejects(assertFormalRuntimeRoot(root,fixtureId));
    await assert.rejects(assertFormalRuntimeRoot(process.cwd(),fixtureId));
  }finally{await rm(root,{recursive:true,force:false});}
});

test('failure codes exclude child output, tokens, URLs and arbitrary errors',()=>{
  assert.equal(formalRuntimeFailureCode(new Error('postgres://reader:secret@production/db Bearer rwb_secret')),'fixture_stage_failed');
  assert.equal(formalRuntimeFailureCode(Object.assign(new Error('not shown'),{fixtureCode:'actual_runtime_cgroup_limits'})),'actual_runtime_cgroup_limits');
  assert.equal(formalRuntimeFailureCode(new Error('Linux HTTP fixture assertion failed: public_boundary_/daily')),'public_boundary__daily');
  assert.equal(formalRuntimeFailureCode({fixtureCode:'secret value'}),'fixture_stage_failed');
});

test('Docker missing-object parsing handles exact network/volume errors without hiding daemon failures',()=>{
  assert.equal(formalMissingDockerResource('Error response from daemon: network '+names.network+' not found\n',names.network),true);
  assert.equal(formalMissingDockerResource('Error response from daemon: get '+names.mediaVolume+': no such volume\n',names.mediaVolume),true);
  assert.equal(formalMissingDockerResource('Error response from daemon: No such image: reader:latest\n','reader:latest'),true);
  assert.equal(formalMissingDockerResource('Error: No such container: '+names.web+'\n',names.web),true);
  assert.equal(formalMissingDockerResource('Error response from daemon: network another-fixture not found',names.network),false);
  assert.equal(formalMissingDockerResource('open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.',names.network),false);
  assert.equal(formalMissingDockerResource('connection refused: Docker unavailable',names.pgVolume),false);
});
