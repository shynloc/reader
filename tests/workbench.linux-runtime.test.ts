import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile,execFileSync,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {parseLinuxRuntimeOptions,linuxRuntimePlan,allowedLinuxArchivePath,fixtureNames,linuxCleanupScript,assertLinuxLocalRoot,linuxFixtureDiagnostic,LinuxFixtureExecutionError,safeLinuxFailureCode,productionContainerReadScript,parseProductionContainerSnapshot,sameProductionContainers,allowedLinuxSupportPath,prepareLinuxSupportArchive,assetSymlinkNodeProgram,assetSymlinkScript,hermesUnitPythonProgram,writeHermesFixtureCredentialsScript,hermesReportsPythonProgram,linuxRuntimeCommandEnvironment} from '../scripts/verify-linux-runtime.mjs';
import {assertLinuxSmokeOrigin,linuxFixtureHealthProbe} from '../scripts/linux-runtime-smoke-client.mjs';

test('Linux verifier is non-executing by default and requires a known build and explicit execution ID',async()=>{
  assert.deepEqual(parseLinuxRuntimeOptions([]),{mode:'plan',buildDir:'.next-verification',expectedBuildId:'',port:5589});
  assert.equal(parseLinuxRuntimeOptions(['--prepare']).mode,'prepare');
  assert.equal(parseLinuxRuntimeOptions(['--execute','--build-id=fixtureBuild42','--port=5590']).mode,'execute');
  for(const args of [['--execute'],['--prepare','--execute'],['--host=production'],['--database=postgres://production/db'],['--env=.env'],['--media=var/media'],['--build-dir=../private'],['--build-id=../secret'],['--port=5588'],['--port=443'],['--keep']])assert.throws(()=>parseLinuxRuntimeOptions(args));
  const limits=linuxRuntimePlan.runtimeLimits;assert.equal(limits.web.memoryMiB+limits.postgres.memoryMiB,768);assert.equal(limits.web.cpu+limits.postgres.cpu,1);assert.equal(limits.installer.serial,true);
  assert.equal(linuxRuntimePlan.networkInternal,false);assert.equal(linuxRuntimePlan.privateBridgeIsolated,true);
  const run=promisify(execFile),result=await run(process.execPath,['scripts/verify-linux-runtime.mjs'],{cwd:process.cwd(),windowsHide:true,timeout:15000,env:{...process.env,DATABASE_URL:'postgres://must-not-connect.invalid/private',WB_MASTER_KEY:'must-not-inherit',WB_MEDIA_DIR:'D:/must-not-read'}});
  const plan=JSON.parse(result.stdout);assert.equal(plan.mode,'plan-only');assert.equal(plan.remoteResourcesStarted,false);assert.equal(plan.productionDataUsed,false);assert.equal(result.stderr,'');assert.equal(result.stdout.includes('must-not-inherit'),false);
});

test('Linux archive allows only runtime artifacts and rejects private paths, node_modules and traversal',()=>{
  for(const path of ['server.js','package-lock.json','.next-verification/server/app/page.js','.next-verification/static/chunks/app.js','public/favicon.ico','data/legacy/studio-public-seed.json','scripts/migrate.mjs','src/lib/workbench/schema-sql.mjs','docs/scheduler-meta.json'])assert.equal(allowedLinuxArchivePath(path,'.next-verification'),true,path);
  for(const path of ['.env','.env.local','var/media/private.png','qa/private.json','tests/fixture.json','.git/config','node_modules/sharp/package.json','.next-verification/node_modules/private','public/../var/private','public/.env.secret','public\\private','/server.js','scripts/verify-isolated-dr.mjs','docs/WORKBENCH-ACCEPTANCE-AUDIT.md'])assert.equal(allowedLinuxArchivePath(path,'.next-verification'),false,path);
  assert.equal(allowedLinuxArchivePath('.next-verification/server/app.js','other'),false);
});

test('remote fixture deletion requires canonical names, exact marker and per-object labels',()=>{
  const names=fixtureNames('0123456789abcdef01234567'),script=linuxCleanupScript(names);
  assert.equal(names.root,'/tmp/reader-linux-fixture-0123456789abcdef01234567');
  assert.match(script,/realpath/);assert.match(script,/reader-linux-runtime-remote-v1:/);assert.match(script,/\.Config.Labels/);assert.match(script,/\.Labels/);assert.match(script,/rm -rf -- "\$root"/);
  assert.ok(script.indexOf('docker container rm -f')>script.indexOf('.Config.Labels'));
  assert.doesNotMatch(script,/prune|reader_reader_pg|\/opt\/reader|compose down|--volumes/);
  assert.throws(()=>fixtureNames('../reader'));assert.throws(()=>linuxCleanupScript({...names,pgVolume:'reader_reader_pg'}));assert.throws(()=>linuxCleanupScript({...names,root:'/opt/reader'}));
});

test('local artifact cleanup requires its own exact OS temporary marker',async()=>{
  const root=await mkdtemp(join(tmpdir(),'reader-linux-runtime-'));
  try{await assert.rejects(()=>assertLinuxLocalRoot(root));await writeFile(join(root,'.reader-linux-runtime-fixture'),'reader-linux-runtime-local-v1\n');assert.equal((await assertLinuxLocalRoot(root)).toLowerCase(),(await realpath(root)).toLowerCase());await writeFile(join(root,'.reader-linux-runtime-fixture'),'wrong');await assert.rejects(()=>assertLinuxLocalRoot(root));await assert.rejects(()=>assertLinuxLocalRoot(process.cwd()));}
  finally{await rm(root,{recursive:true,force:false});}
});

test('HTTP smoke client only accepts explicit non-production loopback origins',async()=>{
  assert.equal(assertLinuxSmokeOrigin('http://127.0.0.1:5589'),'http://127.0.0.1:5589');
  for(const value of ['https://reader.jintao.co.uk','http://127.0.0.1:5588','http://localhost:5589','http://127.0.0.1:80','http://user:secret@127.0.0.1:5589','http://127.0.0.1:5589/private','http://127.0.0.1:5589/?key=private'])assert.throws(()=>assertLinuxSmokeOrigin(value));
  let responseStatus=200;const server=createServer((_request,response)=>{response.statusCode=responseStatus;response.setHeader('content-type','application/json');if(responseStatus===302)response.setHeader('location','https://must-not-follow.invalid');response.end(JSON.stringify({ok:true}));});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();assert.ok(address&&typeof address!=='string');const origin='http://127.0.0.1:'+address.port;
  try{assert.equal((await linuxFixtureHealthProbe(origin)).ok,true);responseStatus=302;const redirected=await linuxFixtureHealthProbe(origin);assert.equal(redirected.status,302);assert.equal(redirected.ok,false);await assert.rejects(()=>linuxFixtureHealthProbe('https://reader.jintao.co.uk'));}
  finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
});

test('execution and cleanup diagnostics retain exact fixture/build identity without error or credential data',()=>{
  const names=fixtureNames('0123456789abcdef01234567');
  const diagnostic=linuxFixtureDiagnostic('fixture_scope',names,'fixtureBuild42',{remotePort:5589,resourcesStarted:false,env:{WB_MASTER_KEY:'MUST_NOT_PRINT'},cookie:'MUST_NOT_PRINT',error:new Error('MUST_NOT_PRINT')});
  assert.deepEqual(diagnostic,{phase:'fixture_scope',fixtureId:names.id,root:names.root,expectedBuildId:'fixtureBuild42',resourcesStarted:false,remotePort:5589});
  const failure=new LinuxFixtureExecutionError('fixture_cleanup_failed',names,'fixtureBuild42','linux_first_http_and_sdk_mcp_checks',['remote_cleanup']);
  assert.equal(failure.diagnostic.fixtureId,names.id);assert.equal(failure.diagnostic.root,names.root);assert.equal(failure.diagnostic.expectedBuildId,'fixtureBuild42');assert.deepEqual(failure.diagnostic.failureCodes,['remote_cleanup']);
  assert.equal(JSON.stringify({diagnostic,failure}).includes('MUST_NOT_PRINT'),false);
  assert.equal(safeLinuxFailureCode(new Error('Linux HTTP fixture assertion failed: public_boundary_/api/status')),'public_boundary__api_status');assert.equal(safeLinuxFailureCode(new Error('MUST_NOT_PRINT API key or DB driver URL')),'runtime_stage_failed');
  assert.throws(()=>linuxFixtureDiagnostic('fixture_scope',{...names,root:'/opt/reader'},'fixtureBuild42'));
});

test('production observation only parses two named container identities and detects each material change',()=>{
  const raw=[{name:'/reader-web-1',containerId:'a'.repeat(64),image:'sha256:'+'b'.repeat(64),running:true,health:'healthy'},{name:'/reader-postgres-1',containerId:'c'.repeat(64),image:'sha256:'+'d'.repeat(64),running:true,health:'healthy'}];
  const parse=(rows:any[])=>parseProductionContainerSnapshot(rows.map(row=>JSON.stringify(row)).join('\n'));
  const before=parse(raw);assert.equal(sameProductionContainers(before,parse([...raw].reverse())),true);
  for(const change of [{containerId:'e'.repeat(64)},{image:'sha256:'+'f'.repeat(64)},{running:false},{health:'unhealthy'}])assert.equal(sameProductionContainers(before,parse([{...raw[0],...change},raw[1]])),false);
  for(const rows of [[raw[0]],raw.concat(raw[0]),[raw[0],{...raw[1],name:'/unrelated'}],[raw[0],{...raw[1],env:{SECRET:'MUST_NOT_PRINT'}}],[{...raw[0],containerId:'invalid'},raw[1]]])assert.throws(()=>parse(rows));
});

test('production boundary command is a bounded read-only inspect without application environments',()=>{
  const command=productionContainerReadScript();assert.match(command,/docker container inspect --format/);assert.match(command,/reader-web-1 reader-postgres-1$/);assert.match(command,/\.Id/);assert.match(command,/\.Image/);assert.match(command,/\.State.Running/);assert.match(command,/\.State.Health.Status/);
  assert.doesNotMatch(command,/\.Config|\.Env|docker (?:exec|run|restart|stop|rm)|prune|\.env|volume/);
});

test('Hermes support archive contains only its two explicit Python files and separate manifest',async()=>{
  for(const name of ['client.py','test_client.py','linux-support-artifacts.json'])assert.equal(allowedLinuxSupportPath(name),true);
  for(const name of ['.env','tests/private.json','__pycache__/client.pyc','../client.py','README.md','prompts/reader-digest.md'])assert.equal(allowedLinuxSupportPath(name),false);
  assert.equal(allowedLinuxArchivePath('integration/hermes/test_client.py','.next-verification'),false);
  const root=await mkdtemp(join(tmpdir(),'reader-linux-runtime-'));
  try{
    await writeFile(join(root,'.reader-linux-runtime-fixture'),'reader-linux-runtime-local-v1\n');const support=await prepareLinuxSupportArchive(root);
    const entries=execFileSync('tar',['-tf',support.archive],{encoding:'utf8',timeout:15000,windowsHide:true}).split(/\r?\n/).map(path=>path.replace(/^\.\//,'').replace(/\/$/,'')).filter(Boolean);
    assert.deepEqual(entries.sort(),['client.py','linux-support-artifacts.json','test_client.py']);assert.equal(support.files.length,2);assert.ok(support.archiveBytes<=1000000);assert.match(support.archiveSha256,/^[a-f0-9]{64}$/);
  }finally{await assertLinuxLocalRoot(root);await rm(root,{recursive:true,force:false});}
});

test('symlink probe requires this fixture label/media mount and an exact PNG UUID/hash, with restorable programs',()=>{
  const names=fixtureNames('0123456789abcdef01234567'),key='01234567-89ab-4cde-8fab-0123456789ab.png',hash='a'.repeat(64);
  for(const mode of ['link','restore']){
    const program=assetSymlinkNodeProgram(key,hash,mode),checked=spawnSync(process.execPath,['--check','--input-type=module'],{input:program,encoding:'utf8',windowsHide:true,timeout:15000});assert.equal(checked.status,0,'generated Node program parses without executing');
    const command=assetSymlinkScript(names,key,hash,mode);assert.match(command,/\.Config.Labels/);assert.match(command,/docker volume inspect.*\.Labels/);assert.ok(command.includes(names.mediaVolume));assert.match(command,/docker exec --user 1000:1000 -i/);assert.match(program,/target='\/app\/package.json'/);assert.match(program,/await rename\(backup,file\)/);assert.match(program,/if\(moved\)await restore\(\)/);
    assert.doesNotMatch(command,/\/opt\/reader|reader_reader_pg|\/etc\/passwd|process\.env\.(?:ADMIN_TOKEN|WB_MASTER_KEY)/);
  }
  for(const bad of ['../secret.png','/app/package.json','01234567-89ab-4cde-8fab-0123456789ab.png/../../other'])assert.throws(()=>assetSymlinkNodeProgram(bad,hash,'link'));
  assert.throws(()=>assetSymlinkNodeProgram(key,'not-a-hash','link'));assert.throws(()=>assetSymlinkNodeProgram(key,hash,'remove'));assert.throws(()=>assetSymlinkScript({...names,mediaVolume:'reader_media'},key,hash,'link'));
});

test('bridge fixture credentials stay in new 0600 files while CLI argv only names config and report files',()=>{
  const names=fixtureNames('0123456789abcdef01234567'),fixtureToken='rwb_'+'fixture_only_'.repeat(4),writer=writeHermesFixtureCredentialsScript(names,5589,fixtureToken),runner=hermesReportsPythonProgram(names),unit=hermesUnitPythonProgram(names);
  assert.match(writer,/umask 077/);assert.match(writer,/chmod 600/);assert.ok(writer.includes('"base_url":"http://127.0.0.1:5589"'));assert.ok(writer.includes('"token_file":"'+names.root+'/bridge-fixture.token"'));
  assert.ok(runner.indexOf("'--config'")<runner.indexOf("'report'"));assert.match(runner,/'reader-digest','content-ops','x-ops'/);assert.match(runner,/range\(2\)/);assert.match(runner,/'captureMode':'historical'/);assert.equal(runner.includes(fixtureToken),false);assert.doesNotMatch(runner,/--token|mimo|\.hermes|reader\.jintao\.co\.uk|\/opt\/reader/);
  assert.match(unit,/hermes-python-unit/);assert.match(unit,/posixTokenPermissionsPassed/);assert.match(unit,/test_linux_token_file_requires_current_owner_and_private_mode/);assert.doesNotMatch(unit,/bridge-fixture\.token|actualHermes|\/opt\/reader/);
  assert.throws(()=>writeHermesFixtureCredentialsScript(names,5588,fixtureToken));assert.throws(()=>writeHermesFixtureCredentialsScript(names,5589,'actual-admin-token'));
});

test('SSH command environment retains required Windows system directories and excludes application credentials',()=>{
  const clean=linuxRuntimeCommandEnvironment({Path:'C:/Windows/System32',ProgramData:'C:/ProgramData',ALLUSERSPROFILE:'C:/ProgramData',SystemRoot:'C:/Windows',USERPROFILE:'C:/Users/Fixture',OPENAI_API_KEY:'MUST_NOT_INHERIT',ADMIN_TOKEN:'MUST_NOT_INHERIT',DATABASE_URL:'postgres://must-not-inherit',HTTP_PROXY:'http://must-not-inherit'});
  assert.equal(clean.ProgramData,'C:/ProgramData');assert.equal(clean.ALLUSERSPROFILE,'C:/ProgramData');assert.equal(clean.Path,'C:/Windows/System32');assert.equal(Object.keys(clean).length,5);assert.equal(JSON.stringify(clean).includes('MUST_NOT_INHERIT'),false);assert.equal(clean.DATABASE_URL,undefined);assert.equal(clean.HTTP_PROXY,undefined);
});
