/** Windows desktop-linux formal Dockerfile builder. Default plan performs no I/O. */
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {lstat,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {privateReleaseBundleSources} from './build-private-release.mjs';

const repository=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const marker='.reader-formal-build-marker',tempPrefix='reader-formal-build-';
const label='uk.co.jintao.reader.formal-build-fixture',buildkitImage='moby/buildkit:v0.32.0';
const dockerBinary='C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
const bytesLimit=256*1024*1024,fileLimit=10000,memoryLimit=3221225472;
const hash=(data,algorithm='sha256')=>createHash(algorithm).update(data).digest('hex');
const check=(value,code)=>{if(!value)throw Object.assign(new Error('Formal build guard: '+code),{formalBuildCode:code});};
const delay=ms=>new Promise(done=>setTimeout(done,ms));
// Record only bounded process state, never probe output or inherited environment.
export function formalControlledProbeDiagnostic(markerSeen,finished,exitCode,elapsedMs){
  const seen=markerSeen===true,done=finished===true;
  return {markerSeen:seen,processFinished:done,exitCode:done&&Number.isSafeInteger(exitCode)&&exitCode>=0&&exitCode<=255?exitCode:null,elapsedMs:Number.isFinite(elapsedMs)?Math.min(600000,Math.max(0,Math.floor(elapsedMs))):null,outcome:seen?(done?'marker_then_exit':'ready'):(done?'exited_before_marker':'marker_not_observed')};
}
const roots=new Set(['Dockerfile','.dockerignore','package.json','package-lock.json','next.config.ts','next-env.d.ts','tsconfig.json','tsconfig.private-release.json','postcss.config.js','postcss.config.mjs','postcss.config.cjs','postcss.config.ts','tailwind.config.js','tailwind.config.ts','instrumentation.ts']);
const metadata=new Set(['docs/sources.json','docs/scheduler-meta.json','docs/SCHEDULER_TASK_ID.txt']);
const seedData=new Set(['data/health/hermes-reader-2026-10-28.snapshot.json','data/legacy/studio-public-seed.json','data/legacy/x-workbench-data.json','data/reader/reader-business-baseline.json']);
export const formalBuildRequiredSources=Object.freeze([...new Set(['Dockerfile','.dockerignore','package.json','package-lock.json','next.config.ts','next-env.d.ts','tsconfig.json','tsconfig.private-release.json',...metadata,...seedData,'scripts/migrate-deployment.mjs','scripts/migrate.mjs','scripts/migrate-workbench.mjs','src/lib/workbench/schema-sql.mjs','scripts/build-private-release.mjs',...privateReleaseBundleSources])]);

export const formalBuildPlan=Object.freeze({mode:'plan-only',resourcesStarted:false,gitRead:false,environmentRead:false,privateDataRead:false,dockerContext:'desktop-linux',push:false,productionContacted:false,productionDomainSwitched:false,
  revisionPolicy:'Explicit existing full 40-hex commit in this repository; never working-tree sources',
  proxyPolicy:'Only an explicit credential-free loopback HTTP(S) proxy; no inherited registry authentication',
  sourcePolicy:'Regular Git blobs from fixed root/src/public/source-script/seed-data/runtime-metadata allowlist; no env, private paths, tests, outputs, symlinks or credential-shaped text',
  limits:{memoryMiB:3072,cpu:1,additionalSwap:0,maxParallelism:1},
  steps:['Validate repository and commit, read allowlisted Git blobs and verify object hashes in a fresh marked temporary context','Use an isolated empty-auth Docker configuration, explicit desktop-linux and one new labeled bridge and docker-container builder','Verify actual HostConfig/cgroup limits and a controlled RUN descendant in the builder namespace before full npm ci/Next build','Build the original Git Dockerfile including the closed CJS release program, load one unique local tag and verify image/source/lock digests','Stop the builder before a network-none bounded default-USER/native-sharp/artifact/BUILD_ID image probe and the read-only release program default plan','Remove only identity-verified probe/builder/state volume/network/marker tree and compare original local containers/tag/global context'],
  releasePackaging:{path:'/app/release',defaultPlanOnly:true,productionReleaseReady:false,compilerInRunner:false},
  notProven:['PG/media/HTTP/MCP runtime acceptance of the new image','Same-image CJS rehearsal apply or reconciliation','Production launcher authority or maintenance window','Actual source export, private migration, production domain or real model/platform/cron execution']});

export function parseFormalBuildOptions(args){
  const options={mode:'plan',revision:'',proxy:''};let selected=false;
  for(const arg of args){
    if(['--plan','--execute'].includes(arg)){check(!selected,'one_mode_only');selected=true;options.mode=arg.slice(2);}
    else if(arg.startsWith('--revision='))options.revision=arg.slice(11);
    else if(arg.startsWith('--proxy='))options.proxy=arg.slice(8);
    else check(false,'unknown_option');
  }
  check(!options.revision||/^[a-f0-9]{40}$/.test(options.revision),'full_git_revision_required');
  check(options.mode!=='execute'||/^[a-f0-9]{40}$/.test(options.revision),'explicit_git_revision_required');
  if(options.proxy)options.proxy=validateFormalBuildProxy(options.proxy);return options;
}
export function validateFormalBuildProxy(value){
  let u;try{u=new URL(value);}catch{check(false,'public_proxy_url');}
  check(['http:','https:'].includes(u.protocol)&&['127.0.0.1','localhost'].includes(u.hostname)&&!u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash,'public_proxy_loopback_only');return u.origin;
}
/** @param {Record<string,string|undefined>} [source] */
export function formalBuildEnvironment(source=process.env,proxy=''){
  const result=Object.fromEntries(Object.entries(source).filter(([key])=>/^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|COMSPEC|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMDRIVE|PROGRAMDATA|ALLUSERSPROFILE)$/i.test(key)));
  if(proxy){const verified=validateFormalBuildProxy(proxy);result.HTTP_PROXY=verified;result.HTTPS_PROXY=verified;}result.NO_PROXY='127.0.0.1,localhost';return result;
}
export function allowedFormalBuildPath(value){
  if(typeof value!=='string'||!value||/[\\\x00-\x1f:]/.test(value)||value.startsWith('/')||value.split('/').some(part=>!part||part==='.'||part==='..'||/^(?:\.env.*|\.git|node_modules|var|qa|tests|test-results|__pycache__|\.next.*|\.cache)$/i.test(part)))return false;
  const name=value.split('/').at(-1);
  if(/\.(?:pyc|tsbuildinfo|log|bak(?:[-.].*)?|pem|key|p12|pfx|sqlite|db|zip|tar|tgz|gz|7z|rar|dump|rwb-source|rwbsnap|rwbss)$/i.test(name)||/^(?:id_rsa|id_ed25519|\.git-credentials|(?:credentials?|secrets?|tokens?)\.(?:json|txt|env|ya?ml))$/i.test(name))return false;
  return roots.has(value)||metadata.has(value)||seedData.has(value)||value.startsWith('src/')||value.startsWith('public/')||/^scripts\/[^/]+\.(?:mjs|ts|py|sh)$/.test(value);
}
export function formalSourceContainsCredential(bytes){
  const text=Buffer.from(bytes).toString('utf8'),matches=text.matchAll(/(?<![A-Za-z0-9_-])(?:rwb_[A-Za-z0-9_-]{24,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16})(?![A-Za-z0-9_-])/g);
  const urlPaths=[];for(const m of text.matchAll(/https?:\/\/[^\s"'<>\\]+/g))try{const u=new URL(m[0]),start=m[0].indexOf('/',m[0].indexOf('://')+3);if(u.username||u.password||start<0)continue;const ends=[m[0].indexOf('?',start),m[0].indexOf('#',start)].filter(n=>n>=0);urlPaths.push({start:m.index+start,end:m.index+(ends.length?Math.min(...ends):m[0].length)});}catch{}
  for(const match of matches){const value=match[0];
    // Only plain-English multiword article URL paths are exempt; literal keys, query, hash and userinfo are not.
    if(value.startsWith('sk-')&&/^[a-z]+(?:-[a-z]+){2,}$/.test(value.slice(3))&&urlPaths.some(p=>match.index>=p.start&&match.index+value.length<=p.end))continue;
    return true;
  }
  return false;
}
export function parseFormalGitTree(bytes){
  const entries=[];for(const line of Buffer.from(bytes).toString('utf8').split('\0').filter(Boolean)){
    const match=line.match(/^(\d{6}) (blob|tree|commit) ([a-f0-9]{40})\t(.+)$/);check(!!match,'git_tree_format');
    const entry={mode:match[1],type:match[2],oid:match[3],path:match[4]};if(!allowedFormalBuildPath(entry.path))continue;
    check(entry.type==='blob'&&['100644','100755'].includes(entry.mode),'regular_git_blobs_only');entries.push(entry);
  }
  check(entries.length>0&&entries.length<=fileLimit&&new Set(entries.map(e=>e.path.toLowerCase())).size===entries.length,'unique_bounded_source_paths');
  entries.sort((a,b)=>a.path.localeCompare(b.path,'en'));return entries;
}
export function parseFormalGitBatch(bytes,entries){
  const buffer=Buffer.from(bytes);let cursor=0,total=0;const files=[];
  for(const entry of entries){const end=buffer.indexOf(10,cursor);check(end>=0,'git_blob_header');const header=buffer.subarray(cursor,end).toString('ascii').match(/^([a-f0-9]{40}) blob (\d+)$/);check(header?.[1]===entry.oid,'git_blob_object');
    const size=Number(header[2]);check(Number.isSafeInteger(size)&&size>=0&&size<=32*1024*1024,'git_blob_size');cursor=end+1;check(cursor+size<buffer.length&&buffer[cursor+size]===10,'git_blob_frame');const data=buffer.subarray(cursor,cursor+size);cursor+=size+1;total+=size;check(total<=bytesLimit,'source_size_limit');
    check(hash(Buffer.concat([Buffer.from('blob '+size+'\0'),data]),'sha1')===entry.oid,'git_blob_checksum');check(!formalSourceContainsCredential(data),'credential_shape_in_git_blob');files.push({...entry,bytes:size,sha256:hash(data),data});
  }
  check(cursor===buffer.length,'git_blob_trailing_data');return files;
}
export async function verifyFormalGitRevision(revision,root,git){
  check(/^[a-f0-9]{40}$/.test(revision),'full_git_revision_required');
  const top=(await git(['rev-parse','--show-toplevel'])).toString().trim();check((await realpath(top)).toLowerCase()===(await realpath(root)).toLowerCase(),'actual_repository_root');
  const actual=(await git(['rev-parse','--verify','--end-of-options',revision+'^{commit}'])).toString().trim();check(actual===revision,'existing_actual_commit');return actual;
}
export function formalBuildNames(id,revision){
  check(/^[a-f0-9]{24}$/.test(id)&&/^[a-f0-9]{40}$/.test(revision),'build_identity_format');const prefix=tempPrefix+id,builder='reader-formal-'+id,node=builder+'0';
  return {id,revision,prefix,builder,node,container:'buildx_buildkit_'+node,stateVolume:'buildx_buildkit_'+node+'_state',network:prefix+'-net',probe:prefix+'-image-probe',tag:'reader-formal-checkpoint:'+revision.slice(0,12)+'-'+id};
}
function canonicalNames(names){check(JSON.stringify(names)===JSON.stringify(formalBuildNames(names.id,names.revision)),'canonical_build_names');}
export function assertFormalBuildkitOwnership(names,info,imageId,capturedId=''){
  canonicalNames(names);check(info.name==='/'+names.container&&/^[a-f0-9]{64}$/.test(info.id)&&(!capturedId||info.id===capturedId),'owned_builder_id_name');
  check(/^sha256:[a-f0-9]{64}$/.test(imageId)&&info.image===imageId&&info.configImage===buildkitImage&&info.network===names.network,'owned_official_builder_image_network');
  check(info.mounts.length===1&&info.mounts[0].Type==='volume'&&info.mounts[0].Name===names.stateVolume&&info.mounts[0].Destination==='/var/lib/buildkit'&&info.mounts[0].RW===true,'owned_builder_state_volume_only');return true;
}
export function assertFormalBuildLimits(info,raw){
  check(info.memory===memoryLimit&&info.memorySwap===memoryLimit&&info.cpuPeriod===100000&&info.cpuQuota===100000&&info.cpuset==='0'&&info.restart==='no','actual_builder_hostconfig_limits');
  const lines=raw.trim().split(/\r?\n/);check(lines[0]==='100000 100000'&&lines[1]===String(memoryLimit)&&lines[2]==='0','actual_builder_cgroup_limits');return true;
}
export function assertFormalBuildParallelism(config){check(/^\s*max-parallelism\s*=\s*1\s*$/m.test(config),'actual_parallelism_one');return true;}
export function assertFormalRunAncestry(raw,pid){
  const lines=raw.trim().split(/\r?\n/);check(Number.isInteger(pid)&&pid>1&&/^0::\/buildkit\/[a-z0-9]+$/.test(lines[0])&&lines[1]==='0::/init','controlled_run_descendant');
  check(lines[2]==='100000 100000'&&lines[3]===String(memoryLimit)&&lines[4]==='0','controlled_run_effective_ancestor_limits');return {executorBuilderPid:pid,executorCgroup:lines[0],builderInitCgroup:lines[1],parentCpu:lines[2],parentMemory:Number(lines[3]),parentSwap:Number(lines[4]),verified:true};
}
export function formalBuildMissingResource(stderr,name){
  if(typeof stderr!=='string'||typeof name!=='string'||!/^[A-Za-z0-9:._/-]{1,180}$/.test(name))return false;const exact=name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp('No such (?:object|container|volume|network|image):?\\s+'+exact+'(?:\\s|$)','i').test(stderr)||new RegExp('network '+exact+' not found(?:\\s|$)','i').test(stderr)||new RegExp('get '+exact+': no such volume(?:\\s|$)','i').test(stderr);
}
export const formalBuildContainerFormat='{"name":{{json .Name}},"id":{{json .Id}},"image":{{json .Image}},"configImage":{{json .Config.Image}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}},"network":{{json .HostConfig.NetworkMode}},"memory":{{json .HostConfig.Memory}},"memorySwap":{{json .HostConfig.MemorySwap}},"cpuPeriod":{{json .HostConfig.CpuPeriod}},"cpuQuota":{{json .HostConfig.CpuQuota}},"cpuset":{{json .HostConfig.CpusetCpus}},"restart":{{json .HostConfig.RestartPolicy.Name}},"running":{{json .State.Running}},"exitCode":{{json .State.ExitCode}},"oomKilled":{{json .State.OOMKilled}},"health":{{with index .State "Health"}}{{json .Status}}{{else}}"none"{{end}}}';
export function parseFormalContainerInspection(value){const parsed=JSON.parse(value);check(parsed&&typeof parsed.running==='boolean'&&typeof parsed.health==='string'&&Array.isArray(parsed.mounts),'container_inspection_shape');return parsed;}
export function assertFormalBuildProbeOwnership(names,info,imageId,capturedId=''){
  canonicalNames(names);check(info.name==='/'+names.probe&&info.labels?.[label]===names.id&&info.image===imageId&&(!capturedId||info.id===capturedId)&&info.mounts.length===0&&info.network==='none','owned_image_probe');return true;
}
export function formalBuildFailureCode(error){return /^[a-z0-9_]{1,100}$/.test(error?.formalBuildCode||'')?error.formalBuildCode:'formal_build_stage_failed';}
export async function assertFormalBuildRoot(root,id){
  check(/^[a-f0-9]{24}$/.test(id),'build_identity_format');const actual=await realpath(root),parent=await realpath(tmpdir()),info=await lstat(root),tag=await lstat(join(root,marker));
  check(!info.isSymbolicLink()&&dirname(actual).toLowerCase()===parent.toLowerCase()&&basename(actual).startsWith(tempPrefix+id+'-'),'exact_build_temp_parent');check(tag.isFile()&&!tag.isSymbolicLink()&&(await readFile(join(actual,marker),'utf8'))===id+'\n','exact_build_marker');return actual;
}
export function formalBuildStage(line){
  if(/RUN npm ci/.test(line))return 'npm_ci';if(/RUN node scripts\/build-private-release\.mjs --build/.test(line))return 'release_program_compile';if(/Creating an optimized production build/.test(line))return 'next_compile';if(/checking validity of types/.test(line))return 'next_types';if(/Collecting page data|Generating static pages/.test(line))return 'next_pages';if(/Collecting build traces/.test(line))return 'next_traces';if(/\[runner\s.*COPY|\[runner\s.*RUN mkdir/.test(line))return 'runner_artifacts';if(/exporting to .*image format|exporting layers/.test(line))return 'image_export';if(/importing to docker/.test(line))return 'image_load';if(/resolving provenance/.test(line))return 'image_metadata';return '';
}
export function assertFormalBuiltImage(info,expected){
  check(info.os==='linux'&&info.arch==='amd64'&&info.user==='nextjs'&&/^sha256:[a-f0-9]{64}$/.test(info.id),'built_image_platform_user');
  check(info.id===expected.manifestDigest||info.id===expected.configDigest,'loaded_image_digest');check(info.labels?.['org.opencontainers.image.revision']===expected.revision&&info.labels?.['uk.co.jintao.reader.formal.fixture']===expected.id&&info.labels?.['uk.co.jintao.reader.source-context-sha256']===expected.sourceSha,'built_image_source_labels');return true;
}
/** @param {ReadonlyArray<{path:string,sha256:string}>} files */
export function formalBuildReleaseSourceBinding(files){
  check(Array.isArray(files),'release_source_binding');const find=path=>{const matches=files.filter(file=>file.path===path);check(matches.length===1&&/^[a-f0-9]{64}$/.test(matches[0].sha256),'release_source_binding');return matches[0].sha256;};
  return Object.freeze({source:Object.freeze(privateReleaseBundleSources.map(path=>Object.freeze({path,sha256:find(path)}))),lockSha256:find('package-lock.json')});
}
/** Synchronous isolated probe expression: no DB connection or application bootstrap.
 * All failures are reduced by the enclosing image probe to its fixed failure code.
 * @param {{source:ReadonlyArray<{path:string,sha256:string}>,lockSha256:string}|null} [binding] */
export function formalBuildReleaseProbeProgram(binding=null){
  const outputs=[...privateReleaseBundleSources.map(path=>path.slice(0,-3)+'.js'),'package.json'].sort();
  return String.raw`(()=>{
    const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),childProcess=require('node:child_process'),root='/app/release';
    const expected=${JSON.stringify(binding)},outputs=${JSON.stringify(outputs)},hash=value=>crypto.createHash('sha256').update(value).digest('hex');
    if(!expected)throw 0;const manifest=JSON.parse(fs.readFileSync(root+'/manifest.json','utf8'));
    if(manifest.format!=='reader-private-release-bundle/1'||manifest.entry!=='scripts/private-migration-release.js'||manifest.productionReleaseReady!==false||JSON.stringify(manifest.runtimeExternalDependencies)!==JSON.stringify(['pg'])||JSON.stringify(manifest.source)!==JSON.stringify(expected.source)||manifest.sourceSha256!==hash(JSON.stringify(expected.source))||manifest.lockSha256!==expected.lockSha256)throw 0;
    if(!Array.isArray(manifest.outputs)||JSON.stringify(manifest.outputs.map(file=>file.path).sort())!==JSON.stringify(outputs))throw 0;
    for(const file of manifest.outputs){if(!/^[a-f0-9]{64}$/.test(file.sha256)||!outputs.includes(file.path)||hash(fs.readFileSync(root+'/'+file.path))!==file.sha256)throw 0;}
    if(JSON.stringify(JSON.parse(fs.readFileSync(root+'/package.json','utf8')))!==JSON.stringify({type:'commonjs',private:true})||!/^[a-f0-9]{24}\n$/.test(fs.readFileSync(root+'/.reader-private-release-bundle','utf8')))throw 0;
    const files=[];function walk(dir,rel=''){const directory=fs.lstatSync(dir);if(!directory.isDirectory()||directory.isSymbolicLink()||directory.uid!==0||directory.gid!==0||(directory.mode&511)!==365)throw 0;for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const name=rel?rel+'/'+entry.name:entry.name,full=path.join(dir,entry.name),stat=fs.lstatSync(full);if(stat.isSymbolicLink())throw 0;if(stat.isDirectory())walk(full,name);else{if(!stat.isFile()||stat.uid!==0||stat.gid!==0||stat.nlink!==1||(stat.mode&511)!==292)throw 0;fs.accessSync(full,fs.constants.R_OK);files.push(name);}}}
    walk(root);if(JSON.stringify(files.sort())!==JSON.stringify([...outputs,'manifest.json','.reader-private-release-bundle'].sort()))throw 0;
    for(const name of ['typescript','tsx']){try{require.resolve(name,{paths:[root,'/app']});throw 0;}catch(error){if(error?.code!=='MODULE_NOT_FOUND')throw 0;}}
    const pgPath=require.resolve('pg',{paths:[root]});if(!pgPath.startsWith('/app/node_modules/pg/')||typeof require(pgPath).Client!=='function')throw 0;
    const command=childProcess.spawnSync(process.execPath,[root+'/'+manifest.entry],{cwd:root,env:{NODE_ENV:'production'},encoding:'utf8',timeout:15000,maxBuffer:65536,stdio:['ignore','pipe','pipe']});
    if(command.error||command.status!==0||command.signal||command.stderr!=='')throw 0;const plan=JSON.parse(command.stdout);
    if(plan.format!=='reader-private-release-cli-plan/1'||plan.mode!=='plan'||plan.resourcesStarted!==false||plan.environmentRead!==false||plan.privateInputsRead!==false||plan.productionContacted!==false||plan.productionReleaseReady!==false||plan.workerStartup!=='forbidden'||plan.mediaPolicy!=='verified-empty-only')throw 0;
    const gateScript="const t=require('/app/release/src/lib/workbench/private-release-production-target.js');let accessed=0,connected=0;const o=new Proxy({},{get(){accessed++;throw Error('input accessed')}}),r={async connect(){connected++;throw Error('connect')},async inspectMedia(){throw Error('inspect')}};Promise.allSettled([t.createProductionReleaseTarget(o),t.createProductionReleaseTarget(o,r)]).then(x=>{if(x.length!==2||x.some(v=>v.status!=='rejected'||v.reason?.code!=='maintenance_gate_unconfigured')||accessed||connected)process.exit(1);process.stdout.write(JSON.stringify({gateUnconfigured:true,inputsRead:0,connections:0}))}).catch(()=>process.exit(1))";
    const gate=childProcess.spawnSync(process.execPath,['-e',gateScript],{cwd:root,env:{NODE_ENV:'production'},encoding:'utf8',timeout:15000,maxBuffer:65536,stdio:['ignore','pipe','pipe']});
    if(gate.error||gate.status!==0||gate.signal||gate.stderr!==''||JSON.stringify(JSON.parse(gate.stdout))!==JSON.stringify({gateUnconfigured:true,inputsRead:0,connections:0}))throw 0;
    return {packaged:true,readOnly:true,manifestVerified:true,gitSourceBound:true,defaultPlanVerified:true,gateUnconfiguredVerified:true,compilerAbsent:true,tsxAbsent:true,pgStandalone:true,productionReleaseReady:false,applyVerified:false};
  })()`;
}
/** @param {{source:ReadonlyArray<{path:string,sha256:string}>,lockSha256:string}|null} [releaseBinding] */
export function formalBuildStaticProbeProgram(releaseBinding=null){
  return String.raw`
const fs=require('node:fs'),path=require('node:path');
const stage=name=>console.error('READER_FORMAL_STATIC_STAGE='+name);
(async()=>{
  stage('release_program');const releaseProgram=${formalBuildReleaseProbeProgram(releaseBinding)};
  stage('sharp_native');const sharp=require('sharp');const png=await sharp({create:{width:2,height:2,channels:3,background:'#0030a7'}}).png().toBuffer();
  stage('build_id');const buildId=fs.readFileSync('/app/.next/BUILD_ID','utf8').trim();if(!/^[A-Za-z0-9_-]{6,128}$/.test(buildId))throw 0;
  stage('required_artifacts');const paths=['/app/server.js','/app/scripts/migrate-deployment.mjs','/app/scripts/migrate.mjs','/app/scripts/migrate-workbench.mjs','/app/src/lib/workbench/schema-sql.mjs','/app/.next/static','/app/public','/app/data/reader/reader-business-baseline.json'];for(const p of paths)if(!fs.existsSync(p))throw 0;
  stage('default_user_media');const media=fs.statSync('/app/var/media'),uid=process.getuid(),gid=process.getgid();if(uid===0||media.uid!==uid||media.gid!==gid)throw 0;
  stage('forbidden_files');let files=0,forbidden=0;const docs=[];
  function walk(dir,rel=''){for(const e of fs.readdirSync(dir,{withFileTypes:true})){const r=rel?rel+'/'+e.name:e.name,parts=r.split('/');if(e.isDirectory()){if(['qa','tests','test-results','integration'].includes(parts[0])||parts.some(p=>['.git','.next-verification','__pycache__'].includes(p))||parts.at(-2)==='node_modules'&&['typescript','tsx'].includes(e.name))forbidden++;walk(path.join(dir,e.name),r);}else{files++;if(parts.some(p=>p.startsWith('.env'))||/\.pyc$|\.bak(?:-|$|\.)/.test(r)||r.startsWith('var/'))forbidden++;if(r.startsWith('docs/'))docs.push(r);}}}
  walk('/app');if(forbidden||JSON.stringify(fs.readdirSync('/app/scripts').sort())!==JSON.stringify(['migrate-deployment.mjs','migrate-workbench.mjs','migrate.mjs'].sort())||JSON.stringify(docs.sort())!==JSON.stringify(['docs/SCHEDULER_TASK_ID.txt','docs/scheduler-meta.json','docs/sources.json'].sort()))throw 0;
  stage('metadata');console.log(JSON.stringify({platform:process.platform,arch:process.arch,node:process.version,uid,gid,buildId,sharpNative:png.subarray(1,4).toString()==='PNG',mediaOwner:{uid:media.uid,gid:media.gid,mode:media.mode&511,empty:fs.readdirSync('/app/var/media').length===0},files,forbidden,requiredArtifacts:true,releaseProgram,nextVersion:require('next/package.json').version,sharpVersion:JSON.parse(fs.readFileSync('/app/node_modules/sharp/package.json','utf8')).version}));
})().catch(()=>{console.error('formal_image_static_probe_failed');process.exit(1)});`;
}

export async function executeFormalBuild(options){
  check(options.mode==='execute'&&/^[a-f0-9]{40}$/.test(options.revision),'explicit_git_revision_required');check(process.platform==='win32','desktop_windows_only');if(options.proxy)validateFormalBuildProxy(options.proxy);
  const names=formalBuildNames(randomBytes(12).toString('hex'),options.revision),root=await realpath(await mkdtemp(join(tmpdir(),names.prefix+'-')));await writeFile(join(root,marker),names.id+'\n',{flag:'wx',mode:0o600});
  const source=join(root,'source'),config=join(root,'docker-config'),probeSource=join(root,'limits-probe'),configFile=join(root,'buildkitd.toml');
  const report={fixtureId:names.id,root,sourceCommit:options.revision,dockerContext:'desktop-linux',tag:names.tag,productionContacted:false,productionDataUsed:false,productionDomainSwitched:false,platformWrites:0,push:false,formalDockerImageBuilt:false,finalImageStaticVerified:false,formalDockerImageVerified:false,phases:[],cleanupSucceeded:false};
  const event=(phase,extra={})=>{report.phases.push({phase,observedAt:new Date().toISOString(),...extra});process.stderr.write(JSON.stringify({fixtureId:names.id,root,revision:options.revision,tag:names.tag,phase,...extra})+'\n');};
  const baseEnv=formalBuildEnvironment(),env={...formalBuildEnvironment(process.env,options.proxy),DOCKER_CONFIG:config},dockerPrefix=['--config',config,'--context','desktop-linux'];
  const active=new Set();let configReady=false,builderAttempted=false,builderId='',officialImageId='',probeId='',builtImageId='',failure='';
  function start(file,args,{input='',timeout=60000,code='command_failed',environment=env,onText=undefined,maxBytes=2_000_000,missingName=''}={}){
    const child=spawn(file,args,{cwd:repository,env:environment,windowsHide:true,stdio:['pipe','pipe','pipe']});const job={child,finished:false,exitCode:null,promise:null};let stdout=[],stderr='',size=0,settled=false;
    job.promise=new Promise((yes,no)=>{const finish=(ok,value)=>{if(settled)return;settled=true;job.finished=true;clearTimeout(timer);active.delete(job);ok?yes(value):no(Object.assign(new Error('Formal build child command failed; output withheld.'),{formalBuildCode:code,childExitCode:job.exitCode}));};const timer=setTimeout(()=>{child.kill();finish(false);},timeout);
      const observe=data=>{if(onText)try{onText(data.toString());}catch{child.kill();finish(false);}};
      child.stdout.on('data',data=>{size+=data.length;if(size>maxBytes){child.kill();finish(false);return;}stdout.push(data);observe(data);});child.stderr.on('data',data=>{stderr=(stderr+data.toString()).slice(-16000);observe(data);});child.on('error',()=>finish(false));child.on('close',exit=>{job.exitCode=exit;if(exit===0)finish(true,Buffer.concat(stdout));else if(missingName&&formalBuildMissingResource(stderr,missingName))finish(true,null);else finish(false);});child.stdin.on('error',()=>{});child.stdin.end(input);
    });job.promise.catch(()=>{});active.add(job);return job;
  }
  const command=async(file,args,opts={})=>await start(file,args,opts).promise;
  const d=(args,opts={})=>command(dockerBinary,[...dockerPrefix,...args],opts);
  const text=async promise=>{const bytes=await promise;return bytes===null?null:bytes.toString().trim();};
  const inspectContainer=async name=>{const value=await text(d(['container','inspect',name,'--format',formalBuildContainerFormat],{missingName:name,code:'container_inspection_failed'}));return value===null?null:parseFormalContainerInspection(value);};
  const inspectAux=async(kind,name)=>{const value=await text(d([kind,'inspect',name,'--format',kind==='network'?'{"name":{{json .Name}},"labels":{{json .Labels}},"containers":{{json .Containers}}}':'{"name":{{json .Name}},"labels":{{json .Labels}}}'],{missingName:name,code:'auxiliary_inspection_failed'}));return value===null?null:JSON.parse(value);};
  async function snapshot(){return {observedAt:new Date().toISOString(),containers:(await text(d(['ps','-aq','--no-trunc']))).split(/\r?\n/).filter(Boolean).sort(),localReaderLatest:await text(d(['image','inspect','reader:latest','--format','{{.Id}}'],{missingName:'reader:latest',code:'old_tag_observation_failed'})),globalContext:await text(command(dockerBinary,['context','show'],{environment:baseEnv,code:'global_context_observation_failed'}))};}
  try{
    event('build_scope');await assertFormalBuildRoot(root,names.id);
    const git=args=>command('git',['--no-replace-objects','-C',repository,...args],{environment:baseEnv,code:'git_source_read_failed',maxBytes:bytesLimit+4*1024*1024});
    await verifyFormalGitRevision(options.revision,repository,git);
    const entries=parseFormalGitTree(await git(['ls-tree','-rz','--full-tree',options.revision]));for(const name of formalBuildRequiredSources)check(entries.some(e=>e.path===name),'required_git_source');check(entries.some(e=>e.path.startsWith('public/')),'public_git_source');
    const batch=await command('git',['--no-replace-objects','-C',repository,'cat-file','--batch'],{environment:baseEnv,input:entries.map(e=>e.oid).join('\n')+'\n',code:'git_blob_batch_failed',maxBytes:bytesLimit+4*1024*1024});const files=parseFormalGitBatch(batch,entries);
    await mkdir(source);for(const file of files){const target=resolve(source,file.path);check(target.startsWith(source+'\\'),'source_path_contained');await mkdir(dirname(target),{recursive:true});await writeFile(target,file.data,{flag:'wx',mode:file.mode==='100755'?0o755:0o644});}
    const manifest=files.map(({data,...file})=>file);report.source={files:manifest,fileCount:manifest.length,canonicalSha256:hash(JSON.stringify(manifest)),lockSha256:files.find(f=>f.path==='package-lock.json').sha256,dockerfileSha256:files.find(f=>f.path==='Dockerfile').sha256};
    event('canonical_git_context_verified',{files:manifest.length,sourceSha256:report.source.canonicalSha256});
    await mkdir(config);const plugin='C:\\Program Files\\Docker\\Docker\\resources\\cli-plugins';await lstat(join(plugin,'docker-buildx.exe'));await writeFile(join(config,'config.json'),JSON.stringify({auths:{},proxies:{},cliPluginsExtraDirs:[plugin]}),{mode:0o600});const metadataDir=join(config,'contexts','meta',hash('desktop-linux'));await mkdir(metadataDir,{recursive:true});await writeFile(join(metadataDir,'meta.json'),JSON.stringify({Name:'desktop-linux',Metadata:{Description:'Reader isolated formal builder'},Endpoints:{docker:{Host:'npipe:////./pipe/dockerDesktopLinuxEngine',SkipTLSVerify:false}}}),{mode:0o600});configReady=true;
    check(await text(d(['version','--format','{{.Server.Os}} {{.Server.Arch}}']))==='linux amd64','local_linux_amd64_engine');report.boundaries={before:await snapshot()};check(await text(d(['image','inspect',names.tag,'--format','{{.Id}}'],{missingName:names.tag,code:'new_tag_inspection_failed'}))===null,'new_tag_does_not_exist');
    const host=JSON.parse(await text(command('powershell.exe',['-NoProfile','-NonInteractive','-Command',"$o=Get-CimInstance Win32_OperatingSystem; [pscustomobject]@{FreePhysicalKiB=$o.FreePhysicalMemory;CFree=(Get-PSDrive C).Free}|ConvertTo-Json -Compress"],{environment:baseEnv,code:'host_headroom_read_failed'})));const vmText=await text(command('wsl.exe',['--distribution','docker-desktop','--exec','sh','-c',"grep -E '^(MemAvailable|SwapTotal|SwapFree):' /proc/meminfo"],{environment:baseEnv,code:'vm_headroom_read_failed'}));const vm={};for(const line of vmText.split('\n')){const match=line.match(/^(\w+):\s+(\d+) kB$/);if(match)vm[match[1]]=Number(match[2]);}check(Number(host.FreePhysicalKiB)>=5*1024*1024&&Number(vm.MemAvailable)>=5*1024*1024&&Number(host.CFree)>=16*1024**3,'host_vm_disk_headroom');report.headroom={host,vm};event('fresh_resource_headroom_verified');
    check(await inspectAux('network',names.network)===null&&await inspectAux('volume',names.stateVolume)===null&&await inspectContainer(names.container)===null&&await inspectContainer(names.probe)===null,'fresh_resource_names');
    event('fixture_network_create_started');await d(['network','create','--driver','bridge','--label',label+'='+names.id,names.network],{code:'labeled_network_create_failed'});const network=await inspectAux('network',names.network);check(network.name===names.network&&network.labels?.[label]===names.id,'new_labeled_network');event('fresh_labeled_network_verified');
    await writeFile(configFile,'[worker.oci]\n  max-parallelism = 1\n',{mode:0o600});builderAttempted=true;
    event('isolated_builder_create_started');await d(['buildx','create','--name',names.builder,'--node',names.node,'--driver','docker-container','--platform','linux/amd64','--buildkitd-config',configFile,'--driver-opt','image='+buildkitImage,'--driver-opt','memory='+memoryLimit,'--driver-opt','memory-swap='+memoryLimit,'--driver-opt','cpu-period=100000','--driver-opt','cpu-quota=100000','--driver-opt','cpuset-cpus=0','--driver-opt','restart-policy=no','--driver-opt','network='+names.network,'desktop-linux'],{code:'isolated_builder_create_failed'});
    event('official_builder_bootstrap_started');await d(['buildx','inspect','--bootstrap',names.builder],{timeout:240000,code:'official_builder_bootstrap_failed'});officialImageId=await text(d(['image','inspect',buildkitImage,'--format','{{.Id}}'],{code:'official_builder_image_inspection_failed'}));const builder=await inspectContainer(names.container);assertFormalBuildkitOwnership(names,builder,officialImageId);builderId=builder.id;report.builderIdentity={containerId:builderId,imageId:officialImageId,stateVolume:names.stateVolume};
    const cgroups=await text(d(['exec',names.container,'sh','-c','cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max']));assertFormalBuildLimits(builder,cgroups);report.builderLimits={memory:builder.memory,memorySwap:builder.memorySwap,cpuQuota:builder.cpuQuota,cpuPeriod:builder.cpuPeriod,cpuset:builder.cpuset,cgroup:cgroups};const actualConfig=await text(d(['exec',names.container,'cat','/etc/buildkit/buildkitd.toml']));assertFormalBuildParallelism(actualConfig);event('actual_builder_limits_verified');
    await mkdir(probeSource);await writeFile(join(probeSource,'probe.cjs'),"console.log('READER_FORMAL_RUN_READY');setTimeout(()=>console.log('READER_FORMAL_RUN_DONE'),45000);",{mode:0o600});await writeFile(join(probeSource,'Dockerfile'),'FROM node:22-alpine\nCOPY probe.cjs /reader-formal-probe.cjs\nRUN node /reader-formal-probe.cjs '+names.id+'\n',{mode:0o600});
    event('controlled_run_probe_started');const probeStarted=Date.now();let ready=false,probeTail='';const probeJob=start(dockerBinary,[...dockerPrefix,'buildx','build','--builder',names.builder,'--platform','linux/amd64','--progress','plain','--no-cache','--output','type=cacheonly',probeSource],{timeout:240000,code:'controlled_run_probe_failed',onText:chunk=>{probeTail=(probeTail+chunk).slice(-16000);if(probeTail.includes('READER_FORMAL_RUN_READY'))ready=true;}});
    for(let i=0;i<900&&!ready&&!probeJob.finished;i++)await delay(200);report.controlledProbe=formalControlledProbeDiagnostic(ready,probeJob.finished,probeJob.exitCode,Date.now()-probeStarted);check(ready&&!probeJob.finished,'controlled_run_ready');const processText=await text(d(['exec',names.container,'ps','-eo','pid,ppid,args']));const matches=processText.split('\n').filter(line=>line.trim().endsWith('node /reader-formal-probe.cjs '+names.id));check(matches.length===1,'unique_controlled_run_process');const pid=Number(matches[0].trim().split(/\s+/)[0]);check(Number.isInteger(pid)&&pid>1,'controlled_run_pid');
    const proof=await text(d(['exec',names.container,'sh','-c','cat /proc/'+pid+'/cgroup /proc/1/cgroup /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max']));report.executorAncestry=assertFormalRunAncestry(proof,pid);await probeJob.promise;event('actual_controlled_run_ancestor_verified');
    for(const file of manifest)check(hash(await readFile(join(source,file.path)))===file.sha256,'context_unchanged_before_build');
    const metadataFile=join(root,'build-metadata.json'),iidFile=join(root,'image-id.txt');let carry='',lineTail='',manifestDigest='',configDigest='',baseDigest='';const seenStages=new Set();const onBuildText=chunk=>{carry=(carry+chunk).slice(-64000);const lines=(lineTail+chunk).split(/\r?\n/);lineTail=lines.pop();for(const line of lines){const stage=formalBuildStage(line);if(stage&&!seenStages.has(stage)){seenStages.add(stage);event('formal_'+stage);}}const m=carry.match(/exporting manifest (sha256:[a-f0-9]{64})/),c=carry.match(/exporting config (sha256:[a-f0-9]{64})/),b=carry.match(/FROM docker\.io\/library\/node:22-alpine@(sha256:[a-f0-9]{64})/);if(m)manifestDigest=m[1];if(c)configDigest=c[1];if(b)baseDigest=b[1];};
    report.formalBuildStarted=true;event('original_dockerfile_build_started');await d(['buildx','build','--builder',names.builder,'--platform','linux/amd64','--progress','plain','--no-cache','--load','--tag',names.tag,'--label','org.opencontainers.image.revision='+options.revision,'--label','uk.co.jintao.reader.formal.fixture='+names.id,'--label','uk.co.jintao.reader.source-context-sha256='+report.source.canonicalSha256,'--metadata-file',metadataFile,'--iidfile',iidFile,'--file',join(source,'Dockerfile'),source],{timeout:3600000,code:'original_dockerfile_build_failed',onText:onBuildText});
    const output=JSON.parse(await readFile(metadataFile,'utf8')),iid=(await readFile(iidFile,'utf8')).trim();manifestDigest=output['containerimage.digest']||manifestDigest;configDigest=output['containerimage.config.digest']||configDigest;check(/^sha256:[a-f0-9]{64}$/.test(manifestDigest)&&iid===manifestDigest,'build_metadata_iid_digest');
    const image=JSON.parse(await text(d(['image','inspect',names.tag,'--format','{"id":{{json .Id}},"os":{{json .Os}},"arch":{{json .Architecture}},"user":{{json .Config.User}},"labels":{{json .Config.Labels}},"repoDigests":{{json .RepoDigests}}}'])));assertFormalBuiltImage(image,{...names,revision:options.revision,manifestDigest,configDigest,sourceSha:report.source.canonicalSha256});builtImageId=image.id;report.image={...image,manifestDigest,configDigest,baseDigest};report.formalDockerImageBuilt=true;report.formalBuildExitCode=0;report.builderCgroupFinal=await text(d(['exec',names.container,'sh','-c','cat /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.swap.current /sys/fs/cgroup/memory.events /sys/fs/cgroup/cpu.stat']));event('formal_build_exit_zero');
    await d(['buildx','stop',names.builder]);event('builder_stopped_before_static_probe');
    event('final_image_probe_create_started');const releaseBinding=formalBuildReleaseSourceBinding(report.source.files),args=['create','--pull=never','--name',names.probe,'--label',label+'='+names.id,'--network','none','--memory','134217728','--memory-swap','134217728','--cpu-period','100000','--cpu-quota','20000','--pids-limit','64','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--entrypoint','node',builtImageId,'-e',formalBuildStaticProbeProgram(releaseBinding)];probeId=await text(d(args,{code:'final_image_probe_create_failed'}));const probeInfo=await inspectContainer(names.probe);assertFormalBuildProbeOwnership(names,probeInfo,builtImageId,probeId);check(probeInfo.memory===134217728&&probeInfo.memorySwap===134217728&&probeInfo.cpuQuota===20000&&probeInfo.cpuPeriod===100000,'actual_static_probe_limits');
    let staticTail='';const staticStages=new Set();report.finalImageStatic=JSON.parse(await text(d(['start','--attach',names.probe],{code:'final_image_static_probe_failed',onText:chunk=>{staticTail=(staticTail+chunk).slice(-8000);for(const match of staticTail.matchAll(/READER_FORMAL_STATIC_STAGE=(release_program|sharp_native|build_id|required_artifacts|default_user_media|forbidden_files|metadata)/g)){if(!staticStages.has(match[1])){staticStages.add(match[1]);event('static_'+match[1]);}}}})));const finished=await inspectContainer(names.probe),release=report.finalImageStatic.releaseProgram;check(!finished.running&&finished.exitCode===0&&!finished.oomKilled&&report.finalImageStatic.sharpNative&&report.finalImageStatic.requiredArtifacts&&report.finalImageStatic.forbidden===0&&release?.packaged===true&&release.gitSourceBound===true&&release.defaultPlanVerified===true&&release.gateUnconfiguredVerified===true&&release.readOnly===true&&release.compilerAbsent===true&&release.tsxAbsent===true&&release.pgStandalone===true&&release.productionReleaseReady===false&&release.applyVerified===false,'actual_final_image_static');report.finalImageStaticVerified=true;event('final_default_user_native_artifacts_verified');
    for(const file of manifest)check(hash(await readFile(join(source,file.path)))===file.sha256,'context_unchanged_after_build');report.sourceUnchangedAfterBuild=true;
  }catch(error){failure=formalBuildFailureCode(error);report.failureCode=failure;if(Number.isInteger(error?.childExitCode))report.childExitCode=error.childExitCode;event('build_failed',{code:failure});}
  finally{
    event('build_cleanup_started');const failures=[];for(const job of active){job.child.kill();try{await job.promise;}catch{}}
    if(configReady){
      try{const probe=await inspectContainer(names.probe);if(probe){check(!!builtImageId,'known_probe_image_for_cleanup');assertFormalBuildProbeOwnership(names,probe,builtImageId,probeId);await d(['rm','--force',names.probe]);check(await inspectContainer(names.probe)===null,'probe_removed');}}catch(error){failures.push(formalBuildFailureCode(error));}
      try{
        const builder=await inspectContainer(names.container);if(builder){if(!officialImageId)officialImageId=await text(d(['image','inspect',buildkitImage,'--format','{{.Id}}']));assertFormalBuildkitOwnership(names,builder,officialImageId,builderId);builderId=builder.id;await d(['rm','--force',names.container]);check(await inspectContainer(names.container)===null,'builder_removed');}
        if(builderAttempted){const instance=join(config,'buildx','instances',names.builder);try{const info=await lstat(instance);check(info.isFile()&&!info.isSymbolicLink(),'own_builder_instance_file');}catch(error){if(error.code!=='ENOENT')throw error;}}
        const volume=await inspectAux('volume',names.stateVolume);if(volume){check(!!builderId,'known_builder_state_owner');await d(['volume','rm',names.stateVolume]);check(await inspectAux('volume',names.stateVolume)===null,'state_volume_removed');}
      }catch(error){failures.push(formalBuildFailureCode(error));}
      if(failures.length===0)try{const network=await inspectAux('network',names.network);if(network){check(network.name===names.network&&network.labels?.[label]===names.id&&Object.keys(network.containers||{}).length===0,'owned_empty_builder_network');await d(['network','rm',names.network]);check(await inspectAux('network',names.network)===null,'network_removed');}}catch(error){failures.push(formalBuildFailureCode(error));}
      if(report.boundaries?.before)try{const after=await snapshot(),before=report.boundaries.before;report.boundaries.after=after;report.boundaries.localContainersUnchanged=JSON.stringify(before.containers)===JSON.stringify(after.containers);report.boundaries.oldLocalTagUnchanged=before.localReaderLatest===after.localReaderLatest;report.boundaries.globalContextUnchanged=before.globalContext===after.globalContext;check(report.boundaries.localContainersUnchanged&&report.boundaries.oldLocalTagUnchanged&&report.boundaries.globalContextUnchanged,'local_boundaries_unchanged');}catch(error){failures.push(formalBuildFailureCode(error));}
    }
    if(failures.length===0)try{await rm(await assertFormalBuildRoot(root,names.id),{recursive:true,force:false});report.cleanupSucceeded=true;}catch(error){failures.push(formalBuildFailureCode(error));}
    report.cleanupFailureCodes=failures;report.candidateImageRetained=!!builtImageId;report.success=!failure&&report.formalDockerImageBuilt&&report.finalImageStaticVerified&&report.cleanupSucceeded;event(report.cleanupSucceeded?'build_fixture_cleanup_complete':'build_fixture_cleanup_failed',{code:failure||'none',cleanupFailureCodes:failures});
  }
  return report;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  (async()=>{const options=parseFormalBuildOptions(process.argv.slice(2));if(options.mode==='plan')console.log(JSON.stringify(formalBuildPlan,null,2));else{const report=await executeFormalBuild(options);console.log(JSON.stringify(report,null,2));if(!report.success)process.exitCode=1;}})().catch(error=>{console.error(JSON.stringify({phase:'options_or_preparation_failed',code:formalBuildFailureCode(error)}));process.exitCode=1;});
}
