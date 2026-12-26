import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,realpath,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,posix} from 'node:path';
import {Script} from 'node:vm';
import {formalBuildPlan,parseFormalBuildOptions,validateFormalBuildProxy,formalBuildEnvironment,allowedFormalBuildPath,formalSourceContainsCredential,parseFormalGitTree,parseFormalGitBatch,verifyFormalGitRevision,formalBuildNames,assertFormalBuildkitOwnership,assertFormalBuildLimits,assertFormalBuildParallelism,assertFormalRunAncestry,formalBuildMissingResource,formalBuildContainerFormat,parseFormalContainerInspection,assertFormalBuildProbeOwnership,formalBuildFailureCode,assertFormalBuildRoot,formalBuildStage,assertFormalBuiltImage,formalBuildStaticProbeProgram,formalBuildRequiredSources,formalBuildReleaseSourceBinding,formalBuildReleaseProbeProgram,formalControlledProbeDiagnostic} from '../scripts/build-formal-image.mjs';
import {privateReleaseBundleSources} from '../scripts/build-private-release.mjs';

const revision='a'.repeat(40),id='b'.repeat(24),names=formalBuildNames(id,revision),official='sha256:'+'c'.repeat(64),image='sha256:'+'d'.repeat(64);
test('controlled probe diagnostics distinguish bounded process states without copying output',()=>{
  assert.deepEqual(formalControlledProbeDiagnostic(false,false,null,186200),{markerSeen:false,processFinished:false,exitCode:null,elapsedMs:186200,outcome:'marker_not_observed'});
  assert.deepEqual(formalControlledProbeDiagnostic(false,true,1,12),{markerSeen:false,processFinished:true,exitCode:1,elapsedMs:12,outcome:'exited_before_marker'});
  assert.equal(formalControlledProbeDiagnostic(true,true,0,15).outcome,'marker_then_exit');
  assert.equal(formalControlledProbeDiagnostic(true,false,0,15).outcome,'ready');
  const bounded=formalControlledProbeDiagnostic(false,true,'secret-output',Infinity);assert.equal(bounded.exitCode,null);assert.equal(bounded.elapsedMs,null);assert.equal(JSON.stringify(bounded).includes('secret-output'),false);
});
function builder(){return {name:'/'+names.container,id:'e'.repeat(64),image:official,configImage:'moby/buildkit:v0.32.0',network:names.network,mounts:[{Type:'volume',Name:names.stateVolume,Destination:'/var/lib/buildkit',RW:true}],memory:3221225472,memorySwap:3221225472,cpuPeriod:100000,cpuQuota:100000,cpuset:'0',restart:'no'};}
function blob(path:string,data:Buffer,mode='100644'){
  const oid=createHash('sha1').update(Buffer.concat([Buffer.from('blob '+data.length+'\0'),data])).digest('hex');
  return {entry:{path,mode,type:'blob',oid},frame:Buffer.concat([Buffer.from(oid+' blob '+data.length+'\n'),data,Buffer.from('\n')])};
}

test('formal builder default plan does not access Git, Docker, environment secrets or worktree data',async()=>{
  assert.deepEqual(parseFormalBuildOptions([]),{mode:'plan',revision:'',proxy:''});
  const result=await promisify(execFile)(process.execPath,['scripts/build-formal-image.mjs'],{cwd:process.cwd(),timeout:15000,windowsHide:true,env:{...process.env,DOCKER_HOST:'tcp://must-not-connect.invalid:2375',DOCKER_AUTH_CONFIG:'private-registry-value',DATABASE_URL:'postgres://must-not-read/private',WB_MASTER_KEY:'not-inherited',HTTP_PROXY:'http://user:secret@outside.invalid:1234'}});
  const plan=JSON.parse(result.stdout);for(const key of ['resourcesStarted','gitRead','environmentRead','privateDataRead','push','productionContacted'])assert.equal(plan[key],false);assert.equal(plan.mode,'plan-only');assert.equal(result.stderr,'');assert.equal(result.stdout.includes('not-inherited'),false);assert.equal(result.stdout.includes('private-registry-value'),false);
  assert.deepEqual(plan.limits,{memoryMiB:3072,cpu:1,additionalSwap:0,maxParallelism:1});
});

test('only explicit full commit and credential-free loopback proxy are accepted; no host/tag/env/keep escape',()=>{
  assert.deepEqual(parseFormalBuildOptions(['--execute','--revision='+revision,'--proxy=http://127.0.0.1:7890']),{mode:'execute',revision,proxy:'http://127.0.0.1:7890'});
  for(const args of [['--execute'],['--execute','--revision=HEAD'],['--revision=f2cfd28'],['--revision='+'a'.repeat(39)],['--revision=../production'],['--plan','--execute'],['--host=reader-host.example.invalid'],['--context=default'],['--tag=reader:latest'],['--env=.env'],['--media=var/media'],['--keep'],['--push']])assert.throws(()=>parseFormalBuildOptions(args));
  for(const proxy of ['http://user:password@127.0.0.1:7890','http://outside.invalid:7890','socks5://127.0.0.1:7890','http://127.0.0.1:7890/private','http://127.0.0.1:7890?token=secret'])assert.throws(()=>validateFormalBuildProxy(proxy));
});

test('tracked private paths, outputs, caches and credential files never enter the Git source allowlist',()=>{
  for(const p of ['Dockerfile','.dockerignore','package-lock.json','next.config.ts','src/lib/workbench/secrets.ts','src/shader/particles.frag','public/.gitkeep','public/icons/logo.svg','scripts/build-formal-image.mjs','data/reader/reader-business-baseline.json','docs/scheduler-meta.json'])assert.equal(allowedFormalBuildPath(p),true,p);
  for(const p of ['.env','.env.example','src/.env.local','var/development-db/data','qa/screenshot.png','tests/check.ts','node_modules/package/index.js','.next/server.js','.next-verification/BUILD_ID','out/index.html','dist/site.js','build/result.json','coverage/summary.json','outputs/export.json','docs/WORKBENCH-FORMAL-IMAGE-EVIDENCE.json','data/private-export.json','integration/hermes/hermes.token','scripts/__pycache__/client.pyc','scripts/mimo_web_search.py.bak-2026','src/credentials.json','public/token.txt','public/id_ed25519','public/key.pem','public/private-export.zip','public/source-snapshot.rwb-source','src/project.tsbuildinfo','../src/app.ts','src/../var/db','C:/private','src\\app.ts','/src/app.ts','src//app.ts'])assert.equal(allowedFormalBuildPath(p),false,p);
});

test('Git tree accepts only regular allowlisted blobs and rejects symlinks/submodules/case collisions',()=>{
  const oid='1'.repeat(40),tree=Buffer.from('100644 blob '+oid+'\tsrc/main.ts\0'+'100644 blob '+oid+'\t.env\0'+'100644 blob '+oid+'\tqa/secret.txt\0');
  assert.deepEqual(parseFormalGitTree(tree).map(e=>e.path),['src/main.ts']);
  assert.throws(()=>parseFormalGitTree(Buffer.from('120000 blob '+oid+'\tsrc/main.ts\0')));
  assert.throws(()=>parseFormalGitTree(Buffer.from('160000 commit '+oid+'\tsrc/nested\0')));
  assert.throws(()=>parseFormalGitTree(Buffer.from('100644 blob '+oid+'\tsrc/Main.ts\0'+'100644 blob '+oid+'\tsrc/main.ts\0')));
});

test('execution revision must resolve to that exact commit in the actual repository',async()=>{
  const root=await realpath(process.cwd()),calls:string[][]=[];
  const git=async(args:string[])=>{calls.push(args);return Buffer.from(args.includes('--show-toplevel')?root:revision);};
  assert.equal(await verifyFormalGitRevision(revision,root,git),revision);
  assert.deepEqual(calls[1],['rev-parse','--verify','--end-of-options',revision+'^{commit}']);
  await assert.rejects(verifyFormalGitRevision('HEAD',root,git));
  await assert.rejects(verifyFormalGitRevision(revision,root,async(args:string[])=>Buffer.from(args.includes('--show-toplevel')?root:'f'.repeat(40))));
  await assert.rejects(verifyFormalGitRevision(revision,root,async()=>Buffer.from(await realpath(tmpdir()))));
  await assert.rejects(verifyFormalGitRevision(revision,root,async(args:string[])=>{if(args.includes('--show-toplevel'))return Buffer.from(root);throw new Error('missing commit');}));
});

test('batch Git blobs preserve binary bytes, verify Git object and SHA256, and reject truncation or secrets',()=>{
  const data=Buffer.from([0,10,13,255,1,34]),file=blob('src/vendor/binary.bin',data),parsed=parseFormalGitBatch(file.frame,[file.entry]);
  assert.equal(Buffer.compare(parsed[0].data,data),0);assert.equal(parsed[0].sha256,createHash('sha256').update(data).digest('hex'));
  assert.throws(()=>parseFormalGitBatch(file.frame.subarray(0,-1),[file.entry]));
  assert.throws(()=>parseFormalGitBatch(Buffer.concat([file.frame,Buffer.from('extra')]),[file.entry]));
  const corrupted=Buffer.from(file.frame);corrupted[corrupted.length-2]^=1;assert.throws(()=>parseFormalGitBatch(corrupted,[file.entry]));
  const secret=blob('src/private-config.ts',Buffer.from('const token="rwb_'+'A'.repeat(40)+'";'));assert.throws(()=>parseFormalGitBatch(secret.frame,[secret.entry]));
  assert.equal(formalSourceContainsCredential(Buffer.from('rwb_'+'A'.repeat(40))),true);assert.equal(formalSourceContainsCredential(Buffer.from("const token = process.env.API_TOKEN;")),false);
  assert.equal(formalSourceContainsCredential(Buffer.from('https://example.test/task-ordinary-public-news-article-slug')),false);
  assert.equal(formalSourceContainsCredential(Buffer.from('https://example.test/sk-public-article-with-several-english-words')),false);
  assert.equal(formalSourceContainsCredential(Buffer.from('sk-public-article-with-several-english-words')),true);
  assert.equal(formalSourceContainsCredential(Buffer.from('https://example.test/?key=sk-public-article-with-several-english-words')),true);
  assert.equal(formalSourceContainsCredential(Buffer.from('https://example.test/#sk-public-article-with-several-english-words')),true);
  assert.equal(formalSourceContainsCredential(Buffer.from('sk-proj-'+'A'.repeat(30)+'1')),true);
  assert.equal(formalSourceContainsCredential(Buffer.from('https://example.test/?key=sk-'+'A'.repeat(30)+'1')),true);
});

test('clean build environment strips registry credentials and inherited proxies; explicit safe proxy is separate',()=>{
  const env=formalBuildEnvironment({PATH:'system',ProgramData:'C:/ProgramData',ALLUSERSPROFILE:'C:/ProgramData',DOCKER_CONFIG:'actual-auth',DOCKER_HOST:'tcp://production',DOCKER_AUTH_CONFIG:'private',HTTP_PROXY:'http://actual-proxy',HTTPS_PROXY:'http://user:secret@127.0.0.1:7890',OPENAI_API_KEY:'private',ADMIN_TOKEN:'private',WB_MASTER_KEY:'private',DATABASE_URL:'private'});
  assert.equal(env.ProgramData,'C:/ProgramData');assert.equal(env.ALLUSERSPROFILE,'C:/ProgramData');
  for(const key of ['DOCKER_CONFIG','DOCKER_HOST','DOCKER_AUTH_CONFIG','HTTP_PROXY','HTTPS_PROXY','OPENAI_API_KEY','ADMIN_TOKEN','WB_MASTER_KEY','DATABASE_URL'])assert.equal(env[key],undefined);
  assert.equal(formalBuildEnvironment({},'http://127.0.0.1:7890').HTTPS_PROXY,'http://127.0.0.1:7890');
});

test('builder cleanup requires captured ID, official image, dedicated network and exact state volume without binds',()=>{
  assert.equal(assertFormalBuildkitOwnership(names,builder(),official,builder().id),true);
  for(const patch of [{name:'/reader-web-1'},{id:'f'.repeat(64)},{image},{configImage:'user/buildkit:latest'},{network:'bridge'},{mounts:[{Type:'bind',Name:names.stateVolume,Destination:'/var/lib/buildkit',RW:true}]},{mounts:[{Type:'volume',Name:'reader_reader_pg',Destination:'/var/lib/buildkit',RW:true}]}])assert.throws(()=>assertFormalBuildkitOwnership(names,{...builder(),...patch},official,builder().id));
  assert.throws(()=>formalBuildNames('../../production',revision));assert.throws(()=>formalBuildNames(id,'HEAD'));
});

test('limits require actual CPU quota and zero-swap cgroups, not requested flags or CPU shares',()=>{
  assert.equal(assertFormalBuildLimits(builder(),'100000 100000\n3221225472\n0\n'),true);
  for(const patch of [{memory:0},{memorySwap:0},{cpuQuota:0},{cpuPeriod:200000},{cpuset:''},{restart:'unless-stopped'}])assert.throws(()=>assertFormalBuildLimits({...builder(),...patch},'100000 100000\n3221225472\n0'));
  for(const raw of ['max 100000\n3221225472\n0','100000 100000\nmax\n0','100000 100000\n3221225472\nmax'])assert.throws(()=>assertFormalBuildLimits(builder(),raw));
  assert.equal(assertFormalBuildParallelism('[worker.oci]\nmax-parallelism = 1\n'),true);
  for(const config of ['max-parallelism = 10','max-parallelism = 16','max-parallelism = 0',''])assert.throws(()=>assertFormalBuildParallelism(config));
});

test('controlled RUN proof must be a real child of the bounded builder parent',()=>{
  const raw='0::/buildkit/controlled123\n0::/init\n100000 100000\n3221225472\n0';assert.equal(assertFormalRunAncestry(raw,209).verified,true);
  for(const invalid of [raw.replace('/buildkit/controlled123','/other/job'),raw.replace('0::/init','0::/host'),raw.replace('100000 100000','200000 100000'),raw.replace('3221225472','max'),raw.replace(/\n0$/,'\nmax')])assert.throws(()=>assertFormalRunAncestry(invalid,209));
  assert.throws(()=>assertFormalRunAncestry(raw,1));
});

test('Docker29 absent-network/volume errors are exact-name only and missing Health uses guarded lookup',()=>{
  assert.equal(formalBuildMissingResource('Error response from daemon: network '+names.network+' not found',names.network),true);
  assert.equal(formalBuildMissingResource('Error response from daemon: get '+names.stateVolume+': no such volume',names.stateVolume),true);
  assert.equal(formalBuildMissingResource('Error: No such image: reader:latest','reader:latest'),true);
  assert.equal(formalBuildMissingResource('network another-fixture not found',names.network),false);
  assert.equal(formalBuildMissingResource('open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.',names.network),false);
  assert.equal(formalBuildContainerFormat.includes('.State.Health'),false);assert.ok(formalBuildContainerFormat.includes('with index .State "Health"'));
  const created=JSON.stringify({running:false,mounts:[],health:'none',exitCode:0});assert.equal(parseFormalContainerInspection(created).health,'none');
  assert.throws(()=>parseFormalContainerInspection(JSON.stringify({running:false,mounts:[]})));
});

test('static probe cleanup cannot adopt a different image, unlabeled container or host mounts',()=>{
  const probe={name:'/'+names.probe,id:'e'.repeat(64),image,labels:{'uk.co.jintao.reader.formal-build-fixture':id},mounts:[],network:'none'};
  assert.equal(assertFormalBuildProbeOwnership(names,probe,image,probe.id),true);
  for(const patch of [{name:'/reader-web-1'},{image:official},{labels:{}},{mounts:[{Type:'bind',Source:'D:/actual'}]},{network:'host'}])assert.throws(()=>assertFormalBuildProbeOwnership(names,{...probe,...patch},image,probe.id));
});

test('Docker29 manifest ID and classic config ID are distinguished without accepting unrelated images',()=>{
  const expected={revision,id,manifestDigest:image,configDigest:official,sourceSha:'f'.repeat(64)},labels={'org.opencontainers.image.revision':revision,'uk.co.jintao.reader.formal.fixture':id,'uk.co.jintao.reader.source-context-sha256':expected.sourceSha};
  const built={id:image,os:'linux',arch:'amd64',user:'nextjs',labels};assert.equal(assertFormalBuiltImage(built,expected),true);assert.equal(assertFormalBuiltImage({...built,id:official},expected),true);
  assert.throws(()=>assertFormalBuiltImage({...built,id:'sha256:'+'a'.repeat(64)},expected));assert.throws(()=>assertFormalBuiltImage({...built,user:'root'},expected));assert.throws(()=>assertFormalBuiltImage({...built,labels:{}},expected));
});

test('native output is reduced to fixed stages and failure codes, not error text',()=>{
  assert.equal(formalBuildStage('#12 Creating an optimized production build ... password=not-output'),'next_compile');
  assert.equal(formalBuildStage('some unknown native stderr Bearer private'), '');
  assert.equal(formalBuildStage('#22 importing to docker'),'image_load');
  assert.equal(formalBuildFailureCode(new Error('postgres://reader:secret@production Bearer private')),'formal_build_stage_failed');
  assert.equal(formalBuildFailureCode(Object.assign(new Error('hidden'),{formalBuildCode:'actual_builder_cgroup_limits'})),'actual_builder_cgroup_limits');
  assert.doesNotThrow(()=>new Script(formalBuildStaticProbeProgram()));
  assert.equal(formalBuildStaticProbeProgram().includes("require('sharp/package.json')"),false);
});

test('recursive temporary cleanup requires exact marker, nonsymlink root and resolved OS-temp parent',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),names.prefix+'-')));try{
    await writeFile(join(root,'.reader-formal-build-marker'),id+'\n');assert.equal(await assertFormalBuildRoot(root,id),root);
    await writeFile(join(root,'.reader-formal-build-marker'),'wrong-marker\n');await assert.rejects(assertFormalBuildRoot(root,id));await assert.rejects(assertFormalBuildRoot(process.cwd(),id));
  }finally{await writeFile(join(root,'.reader-formal-build-marker'),id+'\n');await rm(await assertFormalBuildRoot(root,id),{recursive:true,force:false});}
});

test('Dockerfile compiles the closed release program only in builder and installs readable root-owned read-only artifacts',async()=>{
  const source=await readFile('Dockerfile','utf8'),next=source.indexOf('RUN npm run build'),compile=source.indexOf('RUN node scripts/build-private-release.mjs --build'),runner=source.indexOf('FROM node:22-alpine AS runner');assert.ok(next>=0&&compile>next&&runner>compile);
  const runtime=source.slice(runner);assert.match(runtime,/COPY --from=builder --chown=root:root \/app\/var\/private-release-bundle \.\/release/);assert.match(runtime,/RUN find \/app\/release -type d -exec chmod 0555 \{\} \\\; && find \/app\/release -type f -exec chmod 0444 \{\} \\\;/);assert.ok(runtime.indexOf('USER nextjs')>runtime.indexOf('chmod 0444'));
  assert.doesNotMatch(runtime,/COPY[^\n]*(?:typescript|tsx|\/app\/node_modules|tsconfig\.private-release)/);assert.doesNotMatch(runtime,/RUN[^\n]*(?:npm (?:install|ci)|build-private-release|chmod[^\n]*\/app\/(?:src|scripts|var\/media))/);
  for(const name of ['tsconfig.private-release.json','scripts/build-private-release.mjs',...privateReleaseBundleSources]){assert.equal(allowedFormalBuildPath(name),true,name);assert.ok(formalBuildRequiredSources.includes(name),name);}assert.equal(new Set(formalBuildRequiredSources).size,formalBuildRequiredSources.length);assert.equal(formalBuildPlan.releasePackaging.productionReleaseReady,false);assert.equal(formalBuildPlan.releasePackaging.defaultPlanOnly,true);assert.ok(formalBuildPlan.notProven.includes('Same-image CJS rehearsal apply or reconciliation'));
  assert.equal(formalBuildStage('#17 [builder 7/7] RUN node scripts/build-private-release.mjs --build'),'release_program_compile');
});

const sha=(bytes:string|Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
function releaseProbeFixture(){
  const manifestFiles=[...privateReleaseBundleSources,'package-lock.json'].map(path=>({path,sha256:sha('fixed Git source '+path)})),binding=formalBuildReleaseSourceBinding(manifestFiles),files=new Map<string,Buffer>();
  for(const source of privateReleaseBundleSources)files.set('/app/release/'+source.slice(0,-3)+'.js',Buffer.from('exports.syntheticFixture=true;\n'));
  files.set('/app/release/package.json',Buffer.from(JSON.stringify({type:'commonjs',private:true})+'\n'));const outputs=[...files].map(([path,bytes])=>({path:path.slice('/app/release/'.length),sha256:sha(bytes)}));
  const manifest={format:'reader-private-release-bundle/1',entry:'scripts/private-migration-release.js',runtimeExternalDependencies:['pg'],source:binding.source,sourceSha256:sha(JSON.stringify(binding.source)),lockSha256:binding.lockSha256,outputs,productionReleaseReady:false};files.set('/app/release/manifest.json',Buffer.from(JSON.stringify(manifest)));files.set('/app/release/.reader-private-release-bundle',Buffer.from('b'.repeat(24)+'\n'));
  const directories=new Set<string>(['/app/release']);for(const file of files.keys())for(let dir=posix.dirname(file);dir.startsWith('/app/release');dir=posix.dirname(dir))directories.add(dir);
  const plan={format:'reader-private-release-cli-plan/1',mode:'plan',resourcesStarted:false,environmentRead:false,privateInputsRead:false,productionContacted:false,productionReleaseReady:false,workerStartup:'forbidden',mediaPolicy:'verified-empty-only'};
  const modes=new Map<string,number>(),links=new Set<string>();let compiler='',pg='/app/node_modules/pg/lib/index.js',status=0,stderr='',spawned=0,gateConnected=0;
  const fs={constants:{R_OK:4},readFileSync(file:string,encoding?:string){const bytes=files.get(file);assert.ok(bytes,'Only fixed fixture artifacts may be read');return encoding?bytes.toString('utf8'):Buffer.from(bytes);},accessSync(file:string,permission:number){assert.equal(permission,4);assert.ok(files.has(file));},lstatSync(file:string){const directory=directories.has(file);assert.ok(directory||files.has(file));return {uid:0,gid:0,mode:modes.get(file)??(directory?0o555:0o444),nlink:1,isDirectory:()=>directory,isFile:()=>!directory,isSymbolicLink:()=>links.has(file)};},readdirSync(dir:string){const names=new Set<string>();for(const path of [...directories,...files.keys()])if(path.startsWith(dir+'/'))names.add(path.slice(dir.length+1).split('/')[0]);return [...names].map(name=>({name}));}};
  const customRequire=Object.assign((name:string):unknown=>{if(name==='node:fs')return fs;if(name==='node:path')return posix;if(name==='node:crypto')return {createHash};if(name===pg)return {Client:class{constructor(){assert.fail('No database client may be constructed.');}}};if(name==='node:child_process')return {spawnSync(executable:string,args:string[],options:Record<string,unknown>){spawned++;assert.equal(executable,'/usr/local/bin/node');assert.equal(options.cwd,'/app/release');assert.equal(JSON.stringify(options.env),JSON.stringify({NODE_ENV:'production'}));assert.equal(options.timeout,15000);assert.equal(options.maxBuffer,65536);if(args[0]==='-e'){assert.match(args[1],/createProductionReleaseTarget/);assert.match(args[1],/maintenance_gate_unconfigured/);return {status,signal:null,stderr,stdout:JSON.stringify({gateUnconfigured:true,inputsRead:0,connections:gateConnected})};}assert.equal(JSON.stringify(args),JSON.stringify(['/app/release/scripts/private-migration-release.js']));return {status,signal:null,stderr,stdout:JSON.stringify(plan)};}};assert.fail('Unexpected dependency '+name);},{resolve(name:string,options:{paths:string[]}){assert.ok(options.paths.includes('/app/release'));if(name==='pg')return pg;if(name===compiler)return '/app/node_modules/'+name+'/index.js';throw Object.assign(new Error('fixture module absent'),{code:'MODULE_NOT_FOUND'});}});
  return {binding,manifestFiles,files,modes,links,plan,manifest,setCompiler(value:string){compiler=value;},setPg(value:string){pg=value;},setStatus(value:number){status=value;},setStderr(value:string){stderr=value;},setGateConnected(value:number){gateConnected=value;},get spawned(){return spawned;},run(){return new Script(formalBuildReleaseProbeProgram(binding)).runInNewContext({require:customRequire,process:{execPath:'/usr/local/bin/node'}});}};
}

test('release image probe binds compiled manifest to Git source/lock and executes only default CJS plan without compiler or DB',()=>{
  const f=releaseProbeFixture(),result=f.run();assert.equal(f.spawned,2);assert.equal(result.packaged,true);assert.equal(result.readOnly,true);assert.equal(result.gitSourceBound,true);assert.equal(result.defaultPlanVerified,true);assert.equal(result.gateUnconfiguredVerified,true);assert.equal(result.compilerAbsent,true);assert.equal(result.tsxAbsent,true);assert.equal(result.pgStandalone,true);assert.equal(result.productionReleaseReady,false);assert.equal(result.applyVerified,false);
  const full=formalBuildStaticProbeProgram(f.binding);assert.doesNotThrow(()=>new Script(full));assert.ok(full.indexOf("stage('release_program')")<full.indexOf("stage('sharp_native')"));assert.match(full,/parts\.at\(-2\)==='node_modules'&&\['typescript','tsx'\]\.includes\(e\.name\)/);
  assert.throws(()=>formalBuildReleaseSourceBinding(f.manifestFiles.slice(1)));assert.throws(()=>formalBuildReleaseSourceBinding([...f.manifestFiles,f.manifestFiles[0]]));assert.throws(()=>formalBuildReleaseSourceBinding(f.manifestFiles.map(file=>file.path==='package-lock.json'?{...file,sha256:'wrong'}:file)));
});

test('release image probe rejects substituted outputs, writable or linked programs, hidden dependencies and false default-plan claims',()=>{
  const scenarios=[(f:ReturnType<typeof releaseProbeFixture>)=>f.files.set('/app/release/scripts/private-migration-release.js',Buffer.from('tampered')),(f:ReturnType<typeof releaseProbeFixture>)=>f.files.set('/app/release/unexpected.key',Buffer.from('synthetic only')),(f:ReturnType<typeof releaseProbeFixture>)=>f.modes.set('/app/release',0o755),(f:ReturnType<typeof releaseProbeFixture>)=>f.links.add('/app/release/scripts/private-migration-release.js'),(f:ReturnType<typeof releaseProbeFixture>)=>f.setCompiler('typescript'),(f:ReturnType<typeof releaseProbeFixture>)=>f.setCompiler('tsx'),(f:ReturnType<typeof releaseProbeFixture>)=>f.setPg('/outside/pg/lib/index.js'),(f:ReturnType<typeof releaseProbeFixture>)=>f.setStatus(1),(f:ReturnType<typeof releaseProbeFixture>)=>f.setStderr('PRIVATE_NATIVE_ERROR_MUST_NOT_PRINT'),(f:ReturnType<typeof releaseProbeFixture>)=>f.setGateConnected(1),(f:ReturnType<typeof releaseProbeFixture>)=>{f.plan.resourcesStarted=true;},(f:ReturnType<typeof releaseProbeFixture>)=>{f.plan.productionReleaseReady=true;},(f:ReturnType<typeof releaseProbeFixture>)=>{const manifest={...f.manifest,lockSha256:'f'.repeat(64)};f.files.set('/app/release/manifest.json',Buffer.from(JSON.stringify(manifest)));}];
  for(const scenario of scenarios){const f=releaseProbeFixture();scenario(f);assert.throws(()=>f.run());}
  assert.match(formalBuildStaticProbeProgram(releaseProbeFixture().binding),/catch\(\(\)=>\{console\.error\('formal_image_static_probe_failed'\);process\.exit\(1\)\}\)/);
});


test('both ordinary and formal image contexts exclude synthetic controller and signer from runner',async()=>{
  const dockerfile=await readFile('Dockerfile','utf8'),ignore=await readFile('.dockerignore','utf8');
  assert.match(ignore,/^scripts\/\*\.cjs\s*$/m);
  const copies=dockerfile.split(/\r?\n/).filter(line=>/^COPY --from=builder \/app\/scripts\b/.test(line));
  assert.deepEqual(copies,['COPY --from=builder /app/scripts/migrate-deployment.mjs /app/scripts/migrate.mjs /app/scripts/migrate-workbench.mjs ./scripts/']);
  const probe=formalBuildStaticProbeProgram();assert.match(probe,/readdirSync\('\/app\/scripts'\)/);
});
