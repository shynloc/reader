import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {appendFile,link,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {parsePrivateReleaseCLIOptions,privateReleaseCLIPlan,privateReleaseInputPath,readPrivateReleaseReview,privateReleasePackageSource,privateReleaseCLIErrorCode,PrivateReleaseCLIError,runPrivateReleaseCLI} from '../scripts/private-migration-release';
import {assertPrivateReleaseCompiledClosure,parsePrivateReleaseBundleOptions,privateReleaseBundlePlan,privateReleaseBundleSources} from '../scripts/build-private-release.mjs';

const expected='f'.repeat(64);
async function fixture(run:(root:string)=>Promise<void>){const root=await realpath(await mkdtemp(join(tmpdir(),'reader-private-release-cli-fixture-')));try{await run(root);}finally{await rm(root,{recursive:true,force:false});}}

test('release CLI default is static plan and refuses execute/host/env/URL/secret values',async()=>{
  assert.equal((await runPrivateReleaseCLI([])),privateReleaseCLIPlan);assert.deepEqual(parsePrivateReleaseCLIOptions([]),{mode:'plan',sourcePackage:'',reviewFile:'',masterFd:3,databaseFd:4});
  assert.equal(privateReleaseCLIPlan.environmentRead,false);assert.equal(privateReleaseCLIPlan.privateInputsRead,false);assert.equal(privateReleaseCLIPlan.productionReleaseReady,false);assert.equal(privateReleaseCLIPlan.workerStartup,'forbidden');
  for(const args of [['--execute'],['--production'],['--host=127.0.0.1'],['--database-url=postgres://secret@production/reader'],['--env=.env'],['--master-key=secret'],['--master-fd=5'],['--database-fd=3'],['--sql=DELETE'],['--plan','--preflight'],['--plan','--plan'],['--preflight']])assert.throws(()=>parsePrivateReleaseCLIOptions(args));
  const result=await promisify(execFile)(process.execPath,['--import','tsx','scripts/private-migration-release.ts'],{cwd:process.cwd(),windowsHide:true,timeout:15000,env:{...process.env,DATABASE_URL:'postgres://private-never-connect',LOCAL_PGLITE_PATH:'D:/private-never-open',WB_MASTER_KEY:'PRIVATE-NEVER-READ',DOCKER_HOST:'tcp://private-never-connect'}});
  assert.equal(JSON.parse(result.stdout).privateInputsRead,false);assert.equal(result.stdout.includes('PRIVATE'),false);assert.equal(result.stderr,'');
});

test('explicit modes require independent review, final package and exact fixed FD transport',async()=>fixture(async root=>{
  const common=['--source-package='+join(root,'source.rwbfp'),'--review-file='+join(root,'review.json'),'--master-fd=3','--database-fd=4'];
  for(const mode of ['prepare-rehearsal','preflight'])assert.equal(parsePrivateReleaseCLIOptions(['--'+mode,...common]).mode,mode);
  for(const mode of ['rehearsal-release','reconcile']){assert.throws(()=>parsePrivateReleaseCLIOptions(['--'+mode,...common]));const options=parsePrivateReleaseCLIOptions(['--'+mode,...common,'--expected-plan-sha256='+expected]);assert.equal(options.expectedPlanSha256,expected);}
  assert.throws(()=>parsePrivateReleaseCLIOptions(['--preflight',...common,'--expected-plan-sha256='+expected]));
  assert.throws(()=>parsePrivateReleaseCLIOptions(['--rehearsal-release',...common,'--expected-plan-sha256='+expected,'--expected-plan-sha256='+expected]));
  for(const path of ['relative.rwbfp',join(root,'.env.rwbfp'),join(root,'secrets.rwbfp'),root+'/../source.rwbfp','\\\\server\\source.rwbfp',join(root,'source.rwbfp')+'\n'])assert.throws(()=>privateReleaseInputPath(path,'source'));
  assert.throws(()=>privateReleaseInputPath(join(root,'source.json'),'source'));assert.throws(()=>privateReleaseInputPath(join(root,'review.rwbfp'),'review'));
}));

test('review and package inputs are regular single-link bounded files, and changes fail closed',async()=>fixture(async root=>{
  const review=join(root,'review.json'),source=join(root,'source.rwbfp');await writeFile(review,'{"fixture":true}',{flag:'wx',mode:0o600});await writeFile(source,Buffer.alloc(65540,97),{flag:'wx',mode:0o600});
  assert.deepEqual(await readPrivateReleaseReview(review),{fixture:true});const chunks:Uint8Array[]=[];for await(const chunk of privateReleasePackageSource(source))chunks.push(chunk);assert.equal(Buffer.concat(chunks).length,65540);
  const alias=join(root,'alias.json');await link(review,alias);await assert.rejects(readPrivateReleaseReview(review));await rm(alias);
  const directory=join(root,'directory.json');await mkdir(directory);await assert.rejects(readPrivateReleaseReview(directory));
  await writeFile(review,'{"secret":"MUST-NOT-LOG"');await assert.rejects(readPrivateReleaseReview(review),error=>privateReleaseCLIErrorCode(error)==='input_json_invalid');
  const stream=privateReleasePackageSource(source);await stream.next();await appendFile(source,Buffer.from('change'));await assert.rejects(async()=>{for await(const _ of stream){/* consume only */}},error=>privateReleaseCLIErrorCode(error)==='input_changed');
}));

async function secretChild(master:string,database:string,expression:string){
  const module=pathToFileURL(join(process.cwd(),'scripts','private-migration-release.ts')).href;
  return new Promise<{code:number|null;stdout:string;stderr:string}>((resolve,reject)=>{
    const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e','import {readPrivateReleaseSecretFD,privateReleaseCLIErrorCode} from '+JSON.stringify(module)+';try{'+expression+'}catch(e){console.error(JSON.stringify({code:privateReleaseCLIErrorCode(e)}));process.exitCode=1;}'],{cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe','pipe','pipe'],env:{...process.env,WB_MASTER_KEY:'WRONG-ENV-MASTER',DATABASE_URL:'postgres://WRONG-ENV-DB'}});
    let stdout='',stderr='';child.stdout!.on('data',bytes=>stdout+=bytes);child.stderr!.on('data',bytes=>stderr+=bytes);child.on('error',reject);child.on('close',code=>resolve({code,stdout,stderr}));const a=child.stdio[3] as NodeJS.WritableStream,b=child.stdio[4] as NodeJS.WritableStream;a.on('error',()=>{});b.on('error',()=>{});a.end(master);b.end(database);
  });
}
test('inherited secret pipes are fixed FD3/4, single-line bounded and never echoed or taken from env',async()=>{
  const master='fixture-only-'+ 'a'.repeat(40),database='fixture-only-password';
  const good=await secretChild(master+'\n',database+'\r\n','const m=readPrivateReleaseSecretFD(3,"master"),p=readPrivateReleaseSecretFD(4,"database");console.log(JSON.stringify({masterLength:m.length,passwordLength:p.length}));');
  assert.equal(good.code,0);assert.deepEqual(JSON.parse(good.stdout),{masterLength:master.length,passwordLength:database.length});assert.equal(good.stderr,'');assert.equal(good.stdout.includes(master),false);
  for(const value of ['short','first-line\nsecond-line','a'.repeat(30003)]){const bad=await secretChild(value,database,'readPrivateReleaseSecretFD(3,"master");');assert.equal(bad.code,1);assert.equal(JSON.parse(bad.stderr).code,'secret_input_invalid');assert.equal(bad.stderr.includes(value),false);}
  const wrong=await secretChild(master,database,'readPrivateReleaseSecretFD(4,"master");');assert.equal(wrong.code,1);assert.equal(JSON.parse(wrong.stderr).code,'secret_fd_refused');
});

test('safe CLI failures never expose native messages or arbitrary code payloads',()=>{
  assert.equal(privateReleaseCLIErrorCode(new Error('postgres://private Bearer token')), 'release_command_failed');
  assert.equal(privateReleaseCLIErrorCode(new PrivateReleaseCLIError('input_changed')),'input_changed');
  assert.equal(privateReleaseCLIErrorCode({name:'PrivateMigrationReleaseError',code:'target_changed'}),'target_changed');
  assert.equal(privateReleaseCLIErrorCode({name:'PrivateMigrationReleaseError',code:'secret=PRIVATE'}),'release_command_failed');
  assert.equal(privateReleaseCLIErrorCode({name:'DriverError',code:'private_value'}),'release_command_failed');
});

test('the actual release sources compile to the complete closed dependency graph',async()=>{
  const config=JSON.parse(await readFile('tsconfig.private-release.json','utf8'));
  assert.deepEqual(config.files,privateReleaseBundleSources);
  assert.ok(privateReleaseBundleSources.includes('src/lib/workbench/production-maintenance-gate.ts'));
  assert.ok(privateReleaseBundleSources.includes('src/lib/workbench/private-release-production-native.ts'));
  assert.ok(privateReleaseBundleSources.includes('src/lib/workbench/private-release-production-state-native.ts'));
  assert.equal(privateReleaseBundleSources.some(path=>path.startsWith('tests/')||path.includes('substitute')||path.includes('fixture')),false);
  const files=new Map<string,string>();
  for(const name of privateReleaseBundleSources){
    const source=await readFile(name,'utf8');
    const result=ts.transpileModule(source,{fileName:name,reportDiagnostics:true,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true,isolatedModules:true,strict:true}});
    assert.equal((result.diagnostics||[]).filter(d=>d.category===ts.DiagnosticCategory.Error).length,0,name);
    files.set(name.slice(0,-3)+'.js',result.outputText);
  }
  assert.equal(assertPrivateReleaseCompiledClosure(files,ts),true);
});

test('bundle default is plan and compiled closure rejects application boot, dynamic dependencies and env',async()=>{
  assert.deepEqual(parsePrivateReleaseBundleOptions([]),{build:false});assert.deepEqual(parsePrivateReleaseBundleOptions(['--build']),{build:true});
  for(const args of [['--execute'],['--build','--output=/private'],['--env=.env'],['--install'],['--build','--build']])assert.throws(()=>parsePrivateReleaseBundleOptions(args));
  const files=new Map<string,string>(privateReleaseBundleSources.map(path=>[path.slice(0,-3)+'.js','exports.fixture=true;']));
  files.set('scripts/private-migration-release.js','const core=require("../src/lib/workbench/private-migration-release"); const pg=require("pg"); const fs=require("node:fs");');assert.equal(assertPrivateReleaseCompiledClosure(files,ts),true);
  for(const text of ['require("../src/lib/db")','require("../src/instrumentation")','require("node:child_process")','require(secret)','process.env.DATABASE_URL','process["env"].WB_MASTER_KEY','require("../../outside")']){const bad=new Map(files);bad.set('scripts/private-migration-release.js',text);assert.throws(()=>assertPrivateReleaseCompiledClosure(bad,ts));}
  const result=await promisify(execFile)(process.execPath,['scripts/build-private-release.mjs'],{cwd:process.cwd(),windowsHide:true,timeout:15000,env:{...process.env,DATABASE_URL:'PRIVATE-NEVER-READ'}});assert.equal(JSON.parse(result.stdout).sourceRead,false);assert.equal(result.stderr,'');assert.equal(result.stdout.includes('PRIVATE'),false);assert.equal(privateReleaseBundlePlan.dockerUsed,false);
  const source=await readFile('src/lib/workbench/private-migration-release.ts','utf8'),ast=ts.createSourceFile('release.ts',source,ts.ScriptTarget.ES2022,true,ts.ScriptKind.TS),clients:ts.NewExpression[]=[];
  const visit=(node:ts.Node)=>{if(ts.isNewExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&node.expression.expression.getText(ast)==='pg'&&node.expression.name.text==='Client')clients.push(node);ts.forEachChild(node,visit);};visit(ast);assert.equal(clients.length,1);assert.ok(clients[0].arguments?.length===1&&ts.isObjectLiteralExpression(clients[0].arguments[0]));
  const captured:Record<string,unknown>[]=[];runInNewContext(clients[0].getText(ast),{pg:{Client:class{constructor(config:Record<string,unknown>){captured.push(config);}}},review:{fixture:{port:53199}},options:{databasePassword:'fixture-only-password'},process:{env:{PGSSLMODE:'require',PGOPTIONS:'-c search_path=untrusted',PGCLIENTENCODING:'SQL_ASCII',PGHOST:'production.invalid',PGPORT:'5432',PGUSER:'postgres',PGDATABASE:'production',PGPASSWORD:'PRIVATE-NOT-USED'}}});
  assert.equal(captured.length,1);const config=captured[0];assert.equal(config.host,'127.0.0.1');assert.equal(config.port,53199);assert.equal(config.user,'reader');assert.equal(config.database,'reader');assert.equal(config.password,'fixture-only-password');assert.equal(config.ssl,false);assert.equal(config.options,' ');assert.equal(config.client_encoding,'UTF8');assert.equal(config.statement_timeout,30000);assert.equal(JSON.stringify(config).includes('PRIVATE-NOT-USED'),false);
});
