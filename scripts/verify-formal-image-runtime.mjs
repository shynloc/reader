/** Default-plan-only HTTP/PG fixture for one reviewed, immutable formal image. */
import {spawn} from 'node:child_process';
import {createDecipheriv,createHash,hkdfSync,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,mkdtemp,open,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,parse,resolve,sep} from 'node:path';
import {createServer} from 'node:net';
import {fileURLToPath,pathToFileURL} from 'node:url';

const repository=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const fixtureLabel='uk.co.jintao.reader.formal-runtime-fixture';
const markerName='.reader-formal-runtime-marker',tempPrefix='reader-formal-runtime-';
export const formalImageIdentity=Object.freeze({
  id:'sha256:f6e9fa5eccba1e32122e85ac744f145ada746aa616a84d2bac090e6f7a25fc58',
  buildId:'XNwlXi3IxszO1hwCkisPs',
  commit:'f2cfd28f7ab2c49aa11315db32b3c82f280837a5',
  buildFixture:'6e3c9773aa6401879d701b6f',
  sourceSha:'55af40bade2d2253bfec1afee60f179d1744e7580a8cc52603d785b93ba28186',
});
const reviewedHelpers={
  'scripts/linux-runtime-smoke-client.mjs':'7cff7deb7d5dd207d5e7ac4becfc789dd33989365883d965ec87bfac17e68fcd',
  'scripts/verify-linux-runtime.mjs':'2591d1386de4ad6dd64bb70c2a06f2b91f4575076909df976cd5067e62752ecb',
  'integration/hermes/client.py':'fd2008ebbeb4cd5e12fe41db4fed524a5495962f591dfbf38dd47ef666a51264',
};
const check=(value,code)=>{if(!value)throw Object.assign(new Error('Formal image fixture guard: '+code),{fixtureCode:code});};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const sleep=ms=>new Promise(done=>setTimeout(done,ms));
const digest=/^[a-f0-9]{64}$/,imageDigest=/^sha256:[a-f0-9]{64}$/,buildIdPattern=/^[A-Za-z0-9_-]{6,128}$/;
export const formalSnapshotModules=Object.freeze(['src/lib/workbench/source-snapshot.ts','src/lib/workbench/source-snapshot-media.ts','src/lib/workbench/source-snapshot-archive.ts','src/lib/workbench/source-snapshot-control.ts','src/app/api/workbench/source-snapshots/route.ts','src/components/workbench/SourceSnapshotExport.tsx']);
export function assertFormalRuntimeIdentity(identity){
  check(identity&&['id','commit','buildFixture','sourceSha','buildId'].every(key=>typeof identity[key]==='string')&&imageDigest.test(identity.id)&&/^[a-f0-9]{40}$/.test(identity.commit)&&/^[a-f0-9]{24}$/.test(identity.buildFixture)&&digest.test(identity.sourceSha)&&buildIdPattern.test(identity.buildId),'immutable_candidate_identity');return identity;
}
/** Accept only the completed safe report produced by build-formal-image.mjs, never Docker options. */
export function parseFormalRuntimeCandidateEvidence(value){
  check(value&&value.success===true&&value.formalDockerImageBuilt===true&&value.finalImageStaticVerified===true&&value.cleanupSucceeded===true&&value.sourceUnchangedAfterBuild===true&&value.formalBuildExitCode===0&&value.candidateImageRetained===true,'candidate_build_complete');
  check(value.dockerContext==='desktop-linux'&&value.productionContacted===false&&value.productionDataUsed===false&&value.productionDomainSwitched===false&&value.platformWrites===0&&value.push===false&&value.formalDockerImageVerified===false&&!value.failureCode&&Array.isArray(value.cleanupFailureCodes)&&value.cleanupFailureCodes.length===0,'candidate_build_boundaries');
  const boundary=value.boundaries;check(boundary?.localContainersUnchanged===true&&boundary.oldLocalTagUnchanged===true&&boundary.globalContextUnchanged===true,'candidate_build_cleanup_boundaries');
  const identity=assertFormalRuntimeIdentity({id:value.image?.id,commit:value.sourceCommit,buildFixture:value.fixtureId,sourceSha:value.source?.canonicalSha256,buildId:value.finalImageStatic?.buildId});
  check(value.tag==='reader-formal-checkpoint:'+identity.commit.slice(0,12)+'-'+identity.buildFixture,'candidate_unique_build_tag');
  const image=value.image;check(imageDigest.test(image.manifestDigest)&&imageDigest.test(image.configDigest)&&(identity.id===image.manifestDigest||identity.id===image.configDigest),'candidate_image_digest_consistency');assertFormalImage(image,identity);
  const probe=value.finalImageStatic;check(probe.platform==='linux'&&probe.arch==='x64'&&probe.uid===100&&probe.gid===101&&probe.sharpNative===true&&probe.requiredArtifacts===true&&probe.forbidden===0&&probe.mediaOwner?.uid===100&&probe.mediaOwner?.gid===101&&probe.mediaOwner?.empty===true,'candidate_static_identity_artifacts');
  const files=value.source.files;check(Array.isArray(files)&&files.length>0&&files.length<=10000&&files.length===value.source.fileCount&&sha(JSON.stringify(files))===identity.sourceSha,'candidate_source_manifest_hash');
  const paths=new Set();let bytes=0;
  for(const file of files){
    check(file&&Object.keys(file).join(',')==='mode,type,oid,path,bytes,sha256'&&['100644','100755'].includes(file.mode)&&file.type==='blob'&&/^[a-f0-9]{40}$/.test(file.oid)&&digest.test(file.sha256)&&Number.isSafeInteger(file.bytes)&&file.bytes>=0&&file.bytes<=32*1024*1024,'candidate_regular_source_manifest');
    check(typeof file.path==='string'&&!/[\\\x00-\x1f:]/.test(file.path)&&!file.path.startsWith('/')&&!file.path.split('/').some(part=>!part||part==='.'||part==='..'||/^(?:\.env.*|\.git|node_modules|var|qa|tests|test-results|__pycache__|\.next.*|\.cache)$/i.test(part))&&!paths.has(file.path.toLowerCase()),'candidate_safe_source_paths');paths.add(file.path.toLowerCase());bytes+=file.bytes;
  }
  check(bytes<=256*1024*1024&&files.find(file=>file.path==='package-lock.json')?.sha256===value.source.lockSha256&&digest.test(value.source.lockSha256)&&files.find(file=>file.path==='Dockerfile')?.sha256===value.source.dockerfileSha256&&digest.test(value.source.dockerfileSha256),'candidate_source_lock_dockerfile');
  check(formalSnapshotModules.every(path=>files.some(file=>file.path===path)),'candidate_snapshot_modules_in_source');
  return Object.freeze({...identity,lockSha:value.source.lockSha256,snapshotModules:Object.freeze(formalSnapshotModules.map(path=>Object.freeze({path,sha256:files.find(file=>file.path===path).sha256})))});
}
export function formalCandidateEvidencePath(value){
  check(typeof value==='string'&&value.length<=1000&&isAbsolute(value)&&!/^[\\/]{2}/.test(value)&&!/[\x00-\x1f]/.test(value)&&!value.split(/[\\/]/).some(part=>part==='.'||part==='..'||/^\.env/i.test(part))&&/\.json$/i.test(value)&&!/(?:credentials?|secrets?|tokens?)\./i.test(basename(value)),'candidate_evidence_local_json_path');return resolve(value);
}
/** No raw report, key, arbitrary native output or caller-selected path is returned in runtime evidence. */
export async function loadFormalRuntimeCandidateEvidence(value){
  const file=formalCandidateEvidencePath(value),root=parse(file).root;let current=root;
  for(const part of file.slice(root.length).split(sep)){current=join(current,part);const stat=await lstat(current);check(!stat.isSymbolicLink()&&(current===file?stat.isFile():stat.isDirectory()),'candidate_evidence_regular_path');}
  check((await realpath(file)).toLowerCase()===file.toLowerCase(),'candidate_evidence_canonical_path');
  const before=await lstat(file,{bigint:true});check(before.nlink===1n&&before.size>0n&&before.size<=8388608n,'candidate_evidence_bounded_regular_file');
  const identity=stat=>[stat.dev,stat.ino,stat.mode,stat.nlink,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(':');
  const handle=await open(file,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));
  try{check(identity(await handle.stat({bigint:true}))===identity(before),'candidate_evidence_open_identity');const buffer=Buffer.alloc(Number(before.size));let offset=0;while(offset<buffer.length){const part=await handle.read(buffer,offset,buffer.length-offset,offset);check(part.bytesRead>0,'candidate_evidence_complete_read');offset+=part.bytesRead;}
    check(identity(await handle.stat({bigint:true}))===identity(before)&&identity(await lstat(file,{bigint:true}))===identity(before),'candidate_evidence_unchanged');let parsed;try{parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer));}catch{check(false,'candidate_evidence_json');}return Object.freeze({...parseFormalRuntimeCandidateEvidence(parsed),evidenceSha256:sha(buffer)});
  }finally{await handle.close();}
}
export const formalImageRuntimePlan=Object.freeze({mode:'plan-only',dockerContext:'desktop-linux',image:formalImageIdentity.id,sourceCommit:formalImageIdentity.commit,
  resourcesStarted:false,productionDataUsed:false,productionContacted:false,platformWrites:0,rebuild:false,sourceBindMounted:false,imageDefaultUid:100,imageDefaultGid:101,
  limits:{postgres:{memoryMiB:256,cpu:.35},web:{memoryMiB:512,cpu:.65},migration:{memoryMiB:512,cpu:.65,serialWithWeb:true},totalMemoryMiB:768,totalCpu:1,additionalSwap:0},
  steps:['Verify the exact immutable image and reviewed source labels using a clean desktop-linux context','Create unique marked root and labeled network/PG/media volumes; use only a free loopback 5589 or 5590','Run packaged image migrations and actual production web as its default nextjs user','Reuse reviewed real HTTP/SDK checks, private PNG and controlled symlink restoration, original ZIP, three fixture-only Hermes CLI reports','Recreate only fixture PG/web with the same new volumes, remove setup token, verify persisted identities and revocation','Verify identity and labels before deleting only fixture resources; compare original local container IDs, local reader:latest and global context'],
  notProven:['Production domain or actual private data migration','Real Hermes model/cron or platform publishing']});

export function parseFormalRuntimeOptions(args){
  /** @type {{mode:string,image:string,port:number,candidateEvidence?:string}} */
  const options={mode:'plan',image:'',port:5589};let selected=false;const seen=new Set();
  for(const arg of args){
    const key=arg.split('=')[0];check(!seen.has(key),'duplicate_option');seen.add(key);
    if(['--plan','--execute'].includes(arg)){check(!selected,'one_mode_only');selected=true;options.mode=arg.slice(2);}
    else if(arg.startsWith('--image='))options.image=arg.slice(8);
    else if(arg.startsWith('--port='))options.port=Number(arg.slice(7));
    else if(arg.startsWith('--candidate-evidence='))options.candidateEvidence=formalCandidateEvidencePath(arg.slice(21));
    else check(false,'unknown_option');
  }
  check([5589,5590].includes(options.port),'loopback_port_allowlist');
  check(!options.image||options.image===formalImageIdentity.id,'only_reviewed_image');
  check(!options.candidateEvidence||!options.image,'one_candidate_identity_source');check(options.mode!=='execute'||options.image===formalImageIdentity.id||!!options.candidateEvidence,'explicit_image_required');return options;
}
export function formalFixtureNames(id){
  check(/^[a-f0-9]{24}$/.test(id),'fixture_id');const prefix=tempPrefix+id;
  return {id,prefix,web:prefix+'-web',pg:prefix+'-pg',migrate:prefix+'-migrate',network:prefix+'-net',pgVolume:prefix+'-pg-data',mediaVolume:prefix+'-media'};
}
export function assertFormalImage(info,identity=formalImageIdentity){
  assertFormalRuntimeIdentity(identity);check(info.id===identity.id&&info.os==='linux'&&info.arch==='amd64'&&info.user==='nextjs','reviewed_image_identity');
  check(info.labels?.['org.opencontainers.image.revision']===identity.commit&&info.labels?.['uk.co.jintao.reader.formal.fixture']===identity.buildFixture&&info.labels?.['uk.co.jintao.reader.source-context-sha256']===identity.sourceSha,'reviewed_image_labels');return true;
}
/** @param {Record<string,string|undefined>} [source] */
export function formalRuntimeEnvironment(source=process.env){
  const env=Object.fromEntries(Object.entries(source).filter(([k])=>/^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|COMSPEC|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMDRIVE|PROGRAMDATA|ALLUSERSPROFILE)$/i.test(k)));
  for(const k of ['HTTP_PROXY','HTTPS_PROXY']){const raw=source[k]||source[k.toLowerCase()];if(!raw)continue;try{const u=new URL(raw);if(['http:','https:'].includes(u.protocol)&&['127.0.0.1','localhost'].includes(u.hostname)&&!u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash)env[k]=u.origin;}catch{}}
  env.NO_PROXY='127.0.0.1,localhost';return env;
}
export function assertFormalOwnedContainer(names,name,info,pgImage,identity=formalImageIdentity){
  assertFormalRuntimeIdentity(identity);
  check(JSON.stringify(names)===JSON.stringify(formalFixtureNames(names.id)),'canonical_names');
  check([names.web,names.pg,names.migrate].includes(name)&&info.name==='/'+name&&info.labels?.[fixtureLabel]===names.id,'owned_container_name_label');
  const isPg=name===names.pg;check(info.image===(isPg?pgImage:identity.id),'owned_container_image');
  const mounts=isPg?[{name:names.pgVolume,destination:'/var/lib/postgresql/data'}]:name===names.web?[{name:names.mediaVolume,destination:'/app/var/media'}]:[];
  check(info.mounts.length===mounts.length&&mounts.every(want=>info.mounts.some(m=>m.Type==='volume'&&m.Name===want.name&&m.Destination===want.destination&&m.RW===true)),'owned_container_volume_only');
  check(info.network===names.network&&(!isPg?info.user==='nextjs':true),'owned_container_network_user');return true;
}
export function assertFormalOwnedAux(names,kind,name,info){
  check(JSON.stringify(names)===JSON.stringify(formalFixtureNames(names.id)),'canonical_names');
  check((kind==='network'&&name===names.network)||(kind==='volume'&&[names.pgVolume,names.mediaVolume].includes(name)),'known_auxiliary_name');
  check(info.name===name&&info.labels?.[fixtureLabel]===names.id,'owned_auxiliary_label');return true;
}
export async function assertFormalRuntimeRoot(root,id){
  check(/^[a-f0-9]{24}$/.test(id),'fixture_id');const actual=await realpath(root),parent=await realpath(tmpdir()),stat=await lstat(root),marker=await lstat(join(root,markerName));
  check(!stat.isSymbolicLink()&&dirname(actual).toLowerCase()===parent.toLowerCase()&&basename(actual).startsWith(tempPrefix+id+'-'),'exact_temporary_parent');
  check(marker.isFile()&&!marker.isSymbolicLink()&&(await readFile(join(actual,markerName),'utf8'))===id+'\n','exact_temporary_marker');return actual;
}
export function formalRuntimeFailureCode(error){
  if(error&&/^[a-z0-9_]{1,100}$/.test(error.fixtureCode||''))return error.fixtureCode;
  const match=(error instanceof Error?error.message:'').match(/^Linux HTTP fixture assertion failed: ([a-z0-9_/]{1,90})$/);return match?match[1].replaceAll('/','_'):'fixture_stage_failed';
}
/** Fixed labels only: never retain subprocess output, paths, env or exception text.
 * @param {{reason?:string,exitCode?:number|null,signal?:string|null,spawnCode?:string,stdout?:string,stderr?:string}} input
 */
export function formalMigrationCommandDiagnostic({reason,exitCode,signal,spawnCode,stdout='',stderr=''}={}){
  const reasons=new Set(['timeout','spawn_error','output_limit','nonzero_exit']);
  const codes=new Set(['ENOENT','EACCES','EPERM','EAGAIN','EMFILE','ENFILE']);
  const signals=new Set(['SIGTERM','SIGKILL','SIGINT','SIGABRT']);
  const safeText=(typeof stdout==='string'?stdout.slice(-16000):'')+'\n'+(typeof stderr==='string'?stderr.slice(-16000):'');
  const hints=[];
  if(/\bECONNREFUSED\b|connection refused/i.test(safeText))hints.push('connection_refused');
  if(/password authentication failed|authentication failed for user/i.test(safeText))hints.push('database_authentication');
  if(/\bEACCES\b|permission denied/i.test(safeText))hints.push('permission_denied');
  if(/cannot find module|module_not_found/i.test(safeText))hints.push('module_missing');
  if(/out of memory|heap out of memory/i.test(safeText))hints.push('memory_error');
  return {reason:reasons.has(reason)?reason:'unknown',exitCode:Number.isInteger(exitCode)&&exitCode>=0&&exitCode<=255?exitCode:null,signal:signals.has(signal)?signal:null,spawnCode:reason==='spawn_error'&&codes.has(spawnCode)?spawnCode:null,outputHints:hints};
}
export function formalMigrationContainerDiagnostic(observed,names,pgImage,identity=formalImageIdentity){
  if(!observed)return {status:'missing'};
  assertFormalOwnedContainer(names,names.migrate,observed,pgImage,identity);
  return {status:'verified',running:typeof observed.running==='boolean'?observed.running:null,exitCode:Number.isInteger(observed.exitCode)&&observed.exitCode>=0&&observed.exitCode<=255?observed.exitCode:null,oomKilled:typeof observed.oomKilled==='boolean'?observed.oomKilled:null};
}
export function formalMissingDockerResource(stderr,name){
  if(typeof stderr!=='string'||typeof name!=='string'||!/^[A-Za-z0-9:._/-]{1,180}$/.test(name))return false;
  const exact=name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp('No such (?:object|container|volume|network|image):?\\s+'+exact+'(?:\\s|$)','i').test(stderr)||new RegExp('network '+exact+' not found(?:\\s|$)','i').test(stderr)||new RegExp('get '+exact+': no such volume(?:\\s|$)','i').test(stderr);
}
/** Runs a bounded subprocess; diagnostic is an optional fixed-label projection.
 * @param {string} file
 * @param {string[]} args
 * @param {{cwd?:string,environment?:Record<string,string|undefined>,input?:string,timeout?:number,allowMissing?:boolean,missingName?:string,code?:string,onDiagnostic?:(value:ReturnType<typeof formalMigrationCommandDiagnostic>)=>void}} options
 */
export function runFormalRuntimeCommand(file,args,{cwd,environment,input='',timeout=60000,allowMissing=false,missingName='',code='command_failed',onDiagnostic}={}){
  return new Promise((yes,no)=>{
    const child=spawn(file,args,{cwd,env:environment,windowsHide:true,stdio:['pipe','pipe','pipe']});let stdout='',stderr='',settled=false;
    const finish=(ok,value,diagnostic)=>{if(settled)return;settled=true;clearTimeout(timer);if(!ok&&onDiagnostic)onDiagnostic(formalMigrationCommandDiagnostic({...diagnostic,stdout,stderr}));ok?yes(value):no(Object.assign(new Error('Formal image fixture command failed.'),{fixtureCode:code}));};
    const timer=setTimeout(()=>{child.kill();finish(false,undefined,{reason:'timeout'});},timeout);
    child.on('error',error=>finish(false,undefined,{reason:'spawn_error',spawnCode:error?.code}));child.stdout.on('data',data=>{stdout+=data;if(stdout.length>2_000_000){child.kill();finish(false,undefined,{reason:'output_limit'});}});child.stderr.on('data',data=>{stderr=(stderr+data).slice(-16000);});
    child.on('close',(exit,signal)=>{if(exit===0)finish(true,stdout.trim());else if(allowMissing&&formalMissingDockerResource(stderr,missingName))finish(true,null);else finish(false,undefined,{reason:'nonzero_exit',exitCode:exit,signal});});child.stdin.on('error',()=>{});child.stdin.end(input);
  });
}
export function formalContainerArguments(names,kind,image,envFile,port,identity=formalImageIdentity){
  assertFormalRuntimeIdentity(identity);
  check(JSON.stringify(names)===JSON.stringify(formalFixtureNames(names.id)),'canonical_names');
  check(['pg','web','migrate'].includes(kind)&&[5589,5590].includes(port),'create_kind_port');
  check(kind==='pg'?/^sha256:[a-f0-9]{64}$/.test(image):image===identity.id,'create_known_image');
  const name=names[kind],memory=kind==='pg'?268435456:536870912,quota=kind==='pg'?35000:65000;
  const args=['create','--pull=never','--name',name,'--label',fixtureLabel+'='+names.id,'--network',names.network,'--memory',String(memory),'--memory-swap',String(memory),'--cpu-period','100000','--cpu-quota',String(quota),'--pids-limit','128','--security-opt','no-new-privileges','--env-file',envFile];
  if(kind==='pg')args.push('--mount','type=volume,source='+names.pgVolume+',target=/var/lib/postgresql/data');
  else args.push('--cap-drop','ALL');
  if(kind==='web')args.push('--mount','type=volume,source='+names.mediaVolume+',target=/app/var/media','--publish','127.0.0.1:'+port+':3000','--health-cmd',"node -e \"fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"",'--health-interval','2s','--health-timeout','2s','--health-retries','30','--health-start-period','10s');
  args.push(image);if(kind==='migrate')args.push('node','scripts/migrate-deployment.mjs');return args;
}
export const formalContainerInspectionFormat='{"name":{{json .Name}},"id":{{json .Id}},"image":{{json .Image}},"labels":{{json .Config.Labels}},"user":{{json .Config.User}},"mounts":{{json .Mounts}},"network":{{json .HostConfig.NetworkMode}},"memory":{{json .HostConfig.Memory}},"memorySwap":{{json .HostConfig.MemorySwap}},"cpuQuota":{{json .HostConfig.CpuQuota}},"cpuPeriod":{{json .HostConfig.CpuPeriod}},"ports":{{json .NetworkSettings.Ports}},"bindings":{{json .HostConfig.PortBindings}},"running":{{json .State.Running}},"exitCode":{{json .State.ExitCode}},"oomKilled":{{json .State.OOMKilled}},"health":{{with index .State "Health"}}{{json .Status}}{{else}}"none"{{end}}}';

export async function executeFormalImageRuntime(options){
  check(options.mode==='execute'&&[5589,5590].includes(options.port)&&((options.image===formalImageIdentity.id&&!options.candidateEvidence)||(!options.image&&!!options.candidateEvidence)),'explicit_execution');check(process.platform==='win32','desktop_windows_only');
  const identity=options.candidateEvidence?await loadFormalRuntimeCandidateEvidence(options.candidateEvidence):formalImageIdentity;
  const names=formalFixtureNames(randomBytes(12).toString('hex'));const root=await realpath(await mkdtemp(join(tmpdir(),names.prefix+'-')));await writeFile(join(root,markerName),names.id+'\n',{mode:0o600,flag:'wx'});
  const report={fixtureId:names.id,root,image:identity.id,buildId:identity.buildId,sourceCommit:identity.commit,buildFixture:identity.buildFixture,sourceSha256:identity.sourceSha,candidateMode:!!options.candidateEvidence,...(options.candidateEvidence?{candidateEvidenceSha256:identity.evidenceSha256,lockSha256:identity.lockSha,sourceSnapshotModules:identity.snapshotModules}:{}),dockerContext:'desktop-linux',productionContacted:false,productionDataUsed:false,productionDomainSwitched:false,platformWrites:0,sourceBindMounted:false,rebuild:false,formalDockerImageBuilt:true,formalDockerImageVerified:false,phases:[],cleanupSucceeded:false};
  const stage=name=>{report.phases.push(name);process.stderr.write(JSON.stringify({fixtureId:names.id,root,image:identity.id,phase:name})+'\n');};
  let failure,pgImage='',before,configReady=false,restorationFailure=false;
  const env=formalRuntimeEnvironment(),globalEnv={...env},config=join(root,'docker-config');env.DOCKER_CONFIG=config;
  const docker='C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe',prefix=['--config',config,'--context','desktop-linux'];
  async function command(file,args,{input='',timeout=60000,environment=env,allowMissing=false,missingName='',code='command_failed',onDiagnostic}={}){
    return runFormalRuntimeCommand(file,args,{cwd:repository,environment,input,timeout,allowMissing,missingName,code,onDiagnostic});
  }
  const d=(args,opts={})=>command(docker,[...prefix,...args],opts);
  const container=name=>d(['container','inspect',name,'--format',formalContainerInspectionFormat],{allowMissing:true,missingName:name,code:'container_inspection_failed'}).then(s=>s===null?null:JSON.parse(s));
  const auxiliary=(kind,name)=>d([kind,'inspect',name,'--format',kind==='network'?'{"name":{{json .Name}},"labels":{{json .Labels}},"containers":{{json .Containers}}}':'{"name":{{json .Name}},"labels":{{json .Labels}}}'],{allowMissing:true,missingName:name,code:'auxiliary_inspection_failed'}).then(s=>s===null?null:JSON.parse(s));
  async function snapshot(){const ids=(await d(['ps','-aq','--no-trunc'])).split(/\r?\n/).filter(Boolean).sort();const oldImage=await d(['image','inspect','reader:latest','--format','{{.Id}}'],{allowMissing:true,missingName:'reader:latest',code:'old_reader_tag_observation_failed'});const context=await command(docker,['context','show'],{environment:globalEnv,code:'global_context_observation_failed'});return {observedAt:new Date().toISOString(),containerIds:ids,localReaderLatest:oldImage,globalContext:context};}
  async function removeContainer(name){const info=await container(name);if(!info)return;assertFormalOwnedContainer(names,name,info,pgImage,identity);await d(['rm','--force',name],{code:'owned_container_removal_failed'});check(await container(name)===null,'container_removed');}
  async function create(kind,envFile){const name=names[kind];check(await container(name)===null,'new_container_name');await d(formalContainerArguments(names,kind,kind==='pg'?pgImage:identity.id,envFile,options.port,identity),{code:'fixture_container_create_failed'});const info=await container(name);assertFormalOwnedContainer(names,name,info,pgImage,identity);const memory=kind==='pg'?268435456:536870912,quota=kind==='pg'?35000:65000;check(info.memory===memory&&info.memorySwap===memory&&info.cpuQuota===quota&&info.cpuPeriod===100000,'actual_resource_limits');return info;}
  async function startPg(file){await create('pg',file);await d(['start',names.pg]);for(let i=0;i<90;i++){try{await d(['exec',names.pg,'pg_isready','-q','-U','formal_fixture','-d','formal_fixture'],{timeout:3000,code:'pg_not_ready'});return;}catch{}const status=await container(names.pg);check(status?.running,'postgres_running');await sleep(500);}check(false,'postgres_readiness_timeout');}
  async function startWeb(file){await create('web',file);await d(['start',names.web]);for(let i=0;i<90;i++){const info=await container(names.web);check(info?.running&&!info.oomKilled,'web_running');if(info.health==='healthy')return;await sleep(500);}check(false,'web_health_timeout');}
  try{
    stage('fixture_scope');await assertFormalRuntimeRoot(root,names.id);
    for(const [name,digest]of Object.entries(reviewedHelpers)){const text=await readFile(join(repository,name),'utf8');check(sha(text.replaceAll('\r\n','\n'))===digest,'reviewed_helper_unchanged');}
    await mkdir(config);await writeFile(join(config,'config.json'),JSON.stringify({auths:{},proxies:{}}),{mode:0o600});
    const metadata=join(config,'contexts','meta',sha('desktop-linux'));await mkdir(metadata,{recursive:true});await writeFile(join(metadata,'meta.json'),JSON.stringify({Name:'desktop-linux',Metadata:{Description:'Reader formal image runtime fixture'},Endpoints:{docker:{Host:'npipe:////./pipe/dockerDesktopLinuxEngine',SkipTLSVerify:false}}}),{mode:0o600});configReady=true;
    check((await d(['version','--format','{{.Server.Os}} {{.Server.Arch}}']))==='linux amd64','linux_amd64_engine');
    const image=JSON.parse(await d(['image','inspect',identity.id,'--format','{"id":{{json .Id}},"os":{{json .Os}},"arch":{{json .Architecture}},"user":{{json .Config.User}},"labels":{{json .Config.Labels}}}']));assertFormalImage(image,identity);stage('exact_formal_image_and_helpers_verified');
    before=await snapshot();report.boundaries={before};
    const listener=createServer();await new Promise((yes,no)=>{listener.once('error',()=>no(Object.assign(new Error('port'),{fixtureCode:'loopback_port_busy'})));listener.listen(options.port,'127.0.0.1',yes);});await new Promise((yes,no)=>listener.close(e=>e?no(e):yes()));
    let pg=await d(['image','inspect','postgres:16-alpine','--format','{{.Id}}'],{allowMissing:true,missingName:'postgres:16-alpine',code:'postgres_image_inspection_failed'});if(pg===null){await d(['pull','postgres:16-alpine'],{timeout:180000,code:'anonymous_official_postgres_pull_failed'});pg=await d(['image','inspect','postgres:16-alpine','--format','{{.Id}}']);}check(/^sha256:[a-f0-9]{64}$/.test(pg),'postgres_image_id');pgImage=pg;report.postgresImage=pg;
    for(const [kind,name]of [['network',names.network],['volume',names.pgVolume],['volume',names.mediaVolume]]){check(await auxiliary(kind,name)===null,'new_resource_name');await d([kind,'create','--label',fixtureLabel+'='+names.id,...(kind==='network'?['--driver','bridge']:[]),name]);assertFormalOwnedAux(names,kind,name,await auxiliary(kind,name));}stage('fresh_labeled_network_and_volumes');
    const password=randomBytes(32).toString('hex'),bootstrap=randomBytes(32).toString('hex'),ownerPassword='Formal-aA1!'+randomBytes(16).toString('hex');
    const pgFile=join(root,'fixture-pg.env'),webFile=join(root,'fixture-web.env'),restartFile=join(root,'fixture-web-restarted.env');
    const pgEnv={POSTGRES_DB:'formal_fixture',POSTGRES_USER:'formal_fixture',POSTGRES_PASSWORD:password};
    const webEnv={NODE_ENV:'production',NEXT_TELEMETRY_DISABLED:'1',NODE_OPTIONS:'--max-old-space-size=320',DATABASE_URL:'postgresql://formal_fixture:'+password+'@'+names.pg+':5432/formal_fixture',APP_URL:'http://127.0.0.1:'+options.port,PORT:'3000',HOSTNAME:'0.0.0.0',TZ:'Asia/Shanghai',WB_MASTER_KEY:randomBytes(32).toString('hex'),WB_SETUP_TOKEN:bootstrap,ADMIN_TOKEN:randomBytes(32).toString('hex'),WB_MEDIA_DIR:'/app/var/media'};
    const saveEnv=(file,value)=>writeFile(file,Object.entries(value).map(([k,v])=>k+'='+v).join('\n')+'\n',{flag:'wx',mode:0o600});await saveEnv(pgFile,pgEnv);await saveEnv(webFile,webEnv);const restarted={...webEnv};delete restarted.WB_SETUP_TOKEN;await saveEnv(restartFile,restarted);
    await startPg(pgFile);await create('migrate',webFile);await d(['start','--attach',names.migrate],{timeout:180000,code:'packaged_migration_failed',onDiagnostic:value=>{report.migrationDiagnostic=value;}});const migration=await container(names.migrate);check(!migration.running&&migration.exitCode===0&&!migration.oomKilled,'migration_exit_zero');
    const pgFacts=await d(['exec',names.pg,'psql','-U','formal_fixture','-d','formal_fixture','-At','-c',"SELECT current_setting('server_version_num'),to_regclass('public.topics') IS NOT NULL,to_regclass('public.wb_records') IS NOT NULL"]);check(/^16\d{4}\|t\|t$/.test(pgFacts),'real_pg16_both_schemas');report.postgres={version:Number(pgFacts.split('|')[0]),readerSchema:true,workbenchSchema:true};stage('same_image_packaged_migrations_pg16');await removeContainer(names.migrate);
    await startWeb(webFile);
    const webProof=await container(names.web),pgProof=await container(names.pg);assertFormalOwnedContainer(names,names.web,webProof,pgImage,identity);assertFormalOwnedContainer(names,names.pg,pgProof,pgImage,identity);
    const binding=webProof.ports?.['3000/tcp'];check(Array.isArray(binding)&&binding.length===1&&binding[0].HostIp==='127.0.0.1'&&binding[0].HostPort===String(options.port),'actual_loopback_publish');check(Object.values(pgProof.ports||{}).every(value=>value===null),'postgres_not_published');
    report.resources={totalMemoryMiB:768,totalCpu:1,additionalSwap:0,networkInternal:false,privateBridgeIsolated:true,sourceBindMounted:false,loopbackPort:options.port};
    for(const name of [names.web,names.pg]){const raw=await d(['exec',name,'sh','-c','cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max']);const [cpu,memory,swap]=raw.split('\n'),quota=name===names.web?'65000 100000':'35000 100000',limit=name===names.web?'536870912':'268435456';check(cpu===quota&&memory===limit&&swap==='0','actual_runtime_cgroup_limits');}
    const runtimeIdentity=JSON.parse(await d(['exec',names.web,'node','-e',"console.log(JSON.stringify({uid:process.getuid(),gid:process.getgid(),buildId:require('fs').readFileSync('/app/.next/BUILD_ID','utf8').trim(),owner:require('fs').statSync('/app/var/media').uid}))"]));check(runtimeIdentity.uid===100&&runtimeIdentity.gid===101&&runtimeIdentity.owner===100&&runtimeIdentity.buildId===identity.buildId,'actual_image_user_build_media_owner');report.runtimeIdentity=runtimeIdentity;stage('same_image_runtime_cgroups_loopback_uid_media');
    const helpers=await import('./linux-runtime-smoke-client.mjs'),{assetSymlinkNodeProgram}=await import('./verify-linux-runtime.mjs');
    const clientOptions={fixtureId:names.id,origin:'http://127.0.0.1:'+options.port,originHeader:'http://127.0.0.1:'+options.port,ownerPassword,bootstrap};check((await helpers.linuxFixtureHealthProbe(clientOptions.origin)).ok,'host_http_ready');
    const first=await helpers.firstLinuxSmokePhase(clientOptions);report.phases.push(...first.phases);stage('same_image_http_sdk_private_png');
    try{
      assertFormalOwnedContainer(names,names.web,await container(names.web),pgImage,identity);assertFormalOwnedAux(names,'volume',names.mediaVolume,await auxiliary('volume',names.mediaVolume));
      await d(['exec','-i',names.web,'node','--input-type=module'],{input:assetSymlinkNodeProgram(first.state.assetStorageKey,first.state.imageHash,'link'),code:'controlled_symlink_creation_failed'});
      report.linuxSymlink=await helpers.verifyLinuxSymlinkResponse(clientOptions,first.state);
    }finally{
      try{assertFormalOwnedContainer(names,names.web,await container(names.web),pgImage,identity);assertFormalOwnedAux(names,'volume',names.mediaVolume,await auxiliary('volume',names.mediaVolume));await d(['exec','-i',names.web,'node','--input-type=module'],{input:assetSymlinkNodeProgram(first.state.assetStorageKey,first.state.imageHash,'restore'),code:'controlled_symlink_restore_failed'});}catch{restorationFailure=true;check(false,'symlink_finally_restore_failed');}
    }
    report.linuxSymlink={...report.linuxSymlink,...await helpers.verifyLinuxOriginalRestored(clientOptions,first.state),fixtureVolumeOnly:true};stage('same_image_symlink_rejected_restored_sha');
    report.portableZip=await verifyFormalPortableZip(clientOptions,first.state);stage('same_image_portable_zip_original_sha');
    const client=join(root,'client.py');await writeFile(client,await readFile(join(repository,'integration','hermes','client.py')),{flag:'wx',mode:0o600});const tokenFile=join(root,'fixture-agent.token'),bridgeConfig=join(root,'fixture-bridge.json');await writeFile(tokenFile,first.state.agent.token+'\n',{flag:'wx',mode:0o600});await writeFile(bridgeConfig,JSON.stringify({base_url:clientOptions.origin,token_file:tokenFile,timeout_seconds:20}),{flag:'wx',mode:0o600});
    const receipts=[];for(const role of ['reader-digest','content-ops','x-ops']){const data=join(root,'report-'+role+'.json');await writeFile(data,JSON.stringify({title:'Formal image fixture '+role,status:'completed',observedAt:new Date().toISOString(),captureMode:'historical',outputSummary:'Formal image fixture only; no real Hermes or model execution.'}),{flag:'wx',mode:0o600});const args=['-I','-B',client,'--config',bridgeConfig,'report','--role',role,'--data-file',data,'--idempotency-key','formal-image-fixture-report-001'];const a=JSON.parse(await command('C:\\Program Files\\Python312\\python.exe',args,{code:'fixture_hermes_cli_failed'})),b=JSON.parse(await command('C:\\Program Files\\Python312\\python.exe',args,{code:'fixture_hermes_cli_repeat_failed'}));receipts.push({role,id:a.item?.id,revision:a.item?.revision,repeatedId:b.item?.id,repeatedRevision:b.item?.revision});}
    await rm(tokenFile);report.hermesBridge=await helpers.verifyLinuxHermesReports(clientOptions,first.state,{reports:receipts});stage('same_fixture_agent_three_roles_server_actor');
    if(options.candidateEvidence){report.sourceSnapshot=await verifyFormalSourceSnapshot(clientOptions,first.state,webEnv.WB_MASTER_KEY);stage('same_image_owner_snapshot_gates_database_media_authenticated_archive');}
    await removeContainer(names.web);await removeContainer(names.pg);await startPg(pgFile);await startWeb(restartFile);stage('only_fixture_pg_web_recreated_same_volumes');
    const second=await helpers.restartedLinuxSmokePhase(clientOptions,first.state);report.phases.push(...second.phases);report.privateMediaSha256=second.privateMediaSha256;report.sameImageHttpVerified=true;stage('same_image_persistence_revocation_logout');
  }catch(error){
    failure=formalRuntimeFailureCode(error);report.failureCode=failure;
    if(failure==='packaged_migration_failed'){
      // Inspect only the expected, label/image-verified isolated fixture before cleanup.
      // Never retain environment, raw output, paths or unverified container fields.
      try{report.migrationContainer=formalMigrationContainerDiagnostic(await container(names.migrate),names,pgImage,identity);}catch{report.migrationContainer={status:'unavailable'};}
    }
    stage('fixture_failed');
  }
  finally{
    const cleanupFailures=[];
    if(configReady){
      for(const name of [names.web,names.migrate,names.pg])try{await removeContainer(name);}catch(error){cleanupFailures.push(formalRuntimeFailureCode(error));}
      if(cleanupFailures.length===0)for(const [kind,name]of [['network',names.network],['volume',names.mediaVolume],['volume',names.pgVolume]])try{const info=await auxiliary(kind,name);if(info){assertFormalOwnedAux(names,kind,name,info);if(kind==='network')check(Object.keys(info.containers||{}).length===0,'empty_fixture_network');await d([kind,'rm',name]);check(await auxiliary(kind,name)===null,'auxiliary_removed');}}catch(error){cleanupFailures.push(formalRuntimeFailureCode(error));}
      if(before)try{const after=await snapshot();report.boundaries.after=after;report.boundaries.localContainersUnchanged=JSON.stringify(before.containerIds)===JSON.stringify(after.containerIds);report.boundaries.localReaderTagUnchanged=before.localReaderLatest===after.localReaderLatest;report.boundaries.globalContextUnchanged=before.globalContext===after.globalContext;check(report.boundaries.localContainersUnchanged&&report.boundaries.localReaderTagUnchanged&&report.boundaries.globalContextUnchanged,'local_boundaries_unchanged');}catch(error){cleanupFailures.push(formalRuntimeFailureCode(error));}
    }
    if(cleanupFailures.length===0)try{await rm(await assertFormalRuntimeRoot(root,names.id),{recursive:true,force:false});report.cleanupSucceeded=true;}catch(error){cleanupFailures.push(formalRuntimeFailureCode(error));}
    report.cleanupFailureCodes=cleanupFailures;report.symlinkRestorationFailure=restorationFailure;report.formalDockerImageVerified=!failure&&report.sameImageHttpVerified===true&&(!options.candidateEvidence||report.sourceSnapshot?.verified===true)&&report.cleanupSucceeded&&cleanupFailures.length===0;
    stage(report.cleanupSucceeded?'fixture_cleanup_complete':'fixture_cleanup_failed');
  }
  if(!report.formalDockerImageVerified){process.stderr.write(JSON.stringify({fixtureId:names.id,root,image:identity.id,phase:'cli_failure',failureCode:failure||'cleanup_or_boundary_failed',cleanupFailureCodes:report.cleanupFailureCodes})+'\n');}
  return report;
}

async function verifyFormalPortableZip(options,state){
  const request=async(path,body)=>{const r=await fetch(options.origin+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{origin:options.originHeader,cookie:state.cookie,'content-type':'application/json'},body:JSON.stringify(body)});const bytes=new Uint8Array(await r.arrayBuffer());let value;try{value=JSON.parse(new TextDecoder().decode(bytes));}catch{}return {status:r.status,contentType:r.headers.get('content-type'),bytes,value};};
  let r=await request('/api/workbench/records/accounts',{data:{name:'Formal image fixture X',platform:'x',handle:'formal_fixture',publishingMode:'manual'}});check(r.status===201,'portable_fixture_account');const account=r.value.item;
  r=await request('/api/workbench/records/variants',{data:{title:'Formal image fixture portable draft',projectId:state.projectId,accountId:account.id,platform:'x',format:'x-post',body:'Formal image portable original fixture',status:'draft',mediaAssets:[state.assetId]}});check(r.status===201,'portable_fixture_variant');const variant=r.value.item;
  const input={projectId:state.projectId,variantId:variant.id,revision:variant.revision,projectRevision:2};r=await request('/api/workbench/editor-export?preview=1',input);check(r.status===200&&r.value.canExport===true&&r.value.images.length===1,'portable_zip_preview');
  r=await request('/api/workbench/editor-export',{...input,fingerprint:r.value.fingerprint});check(r.status===200&&r.contentType==='application/zip','portable_zip_download');
  const {unzipSync,strFromU8}=await import('fflate'),files=unzipSync(r.bytes),metadata=JSON.parse(strFromU8(files['layout.acks.json'])).readerWorkbench;check(metadata.assets.length===1&&sha(files[metadata.assets[0].path])===state.imageHash,'portable_zip_original_sha');return {originalAssets:1,originalSha256:state.imageHash,zipSha256:sha(r.bytes)};
}

/** Independent fixture-only archive readback: authenticate before parsing or reporting any plaintext. */
export function verifyFormalSnapshotArchive(input,masterKey,summary,state){
  let plaintext,key,seed;
  try{
    const bytes=Buffer.from(input),magic=Buffer.from('RWBSP01\n');check(bytes.length>28&&bytes.length<=32*1024*1024&&bytes.subarray(0,8).equals(magic),'snapshot_archive_bounds_magic');
    check(typeof masterKey==='string'&&masterKey.length>=32&&masterKey.length<=30000&&summary&&sha(bytes)===summary.archive?.cipherHash&&bytes.length===summary.archive.bytes,'snapshot_archive_cipher_receipt');
    const size=bytes.readUInt32BE(8),offset=12+size;check(size>0&&size<=2048&&offset+16<bytes.length,'snapshot_archive_header_bounds');
    const header=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(12,offset)));
    check(header&&Object.keys(header).sort().join(',')==='cipher,createdAt,id,iv,kdf,salt,version'&&header.version===1&&header.cipher==='AES-256-GCM'&&header.kdf==='HKDF-SHA256'&&header.id===summary.id&&header.createdAt===summary.createdAt&&new Date(header.createdAt).toISOString()===header.createdAt&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(header.id),'snapshot_archive_header');
    for(const [name,length]of [['salt',32],['iv',12]])check(typeof header[name]==='string'&&/^[-_A-Za-z0-9]+$/.test(header[name])&&Buffer.from(header[name],'base64url').length===length&&Buffer.from(header[name],'base64url').toString('base64url')===header[name],'snapshot_archive_kdf_material');
    seed=createHash('sha256').update(masterKey).digest();key=Buffer.from(hkdfSync('sha256',seed,Buffer.from(header.salt,'base64url'),Buffer.from('reader-workbench:private-source-snapshot:v1'),32));
    const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(header.iv,'base64url'));decipher.setAAD(bytes.subarray(0,offset));decipher.setAuthTag(bytes.subarray(-16));
    const pending=decipher.update(bytes.subarray(offset,-16));try{plaintext=Buffer.concat([pending,decipher.final()]);}finally{pending.fill(0);}
    check(sha(plaintext)===summary.archive.plainHash&&plaintext.at(-1)===10,'snapshot_archive_authenticated_plain_receipt');
    const lines=new TextDecoder('utf-8',{fatal:true}).decode(plaintext).slice(0,-1).split('\n');check(lines.length>3&&lines.length<=100000&&lines.length===summary.archive.frames&&lines.every(line=>line.length>0&&Buffer.byteLength(line)<=4*1024*1024),'snapshot_archive_frame_bounds');
    const frames=lines.map(line=>JSON.parse(line));check(frames.every(frame=>frame&&typeof frame==='object'&&!Array.isArray(frame)&&typeof frame.type==='string'),'snapshot_archive_frame_objects');
    const context=frames[0],manifest=frames.at(-1);check(context.type==='capture-context'&&context.format==='reader-private-source-artifact/1'&&context.id===summary.id&&typeof context.ownerId==='string'&&digest.test(context.namespace)&&context.mode==='rehearsal'&&context.cutoverFrozen===false,'snapshot_archive_capture_context');
    check(manifest.type==='archive-manifest'&&manifest.format==='reader-private-source-artifact/1'&&manifest.complete===true&&manifest.mode==='rehearsal'&&manifest.cutoverFrozen===false&&summary.mode==='rehearsal'&&summary.cutoverFrozen===false,'snapshot_archive_complete_rehearsal');
    const schemas=frames.filter(frame=>frame.type==='database-schema');check(schemas.length===1,'snapshot_one_database_schema');const schema=schemas[0];
    const requiredTables=['topics','digests','digest_items','generation_runs','page_views','page_dwells','wb_users','wb_sessions','wb_agents','wb_records','wb_article_ingest_keys','wb_record_versions','wb_record_secrets','wb_idempotency','wb_audit'];
    check(schema.format==='reader-source-snapshot/1'&&Array.isArray(schema.tables)&&schema.tables.length>=15&&schema.tables.length<=100&&new Set(schema.tables.map(table=>table.name)).size===schema.tables.length&&requiredTables.every(name=>schema.tables.some(table=>table.name===name))&&Array.isArray(schema.sequences)&&Array.isArray(schema.schemaObjects)&&Array.isArray(schema.optionalTablesAbsent),'snapshot_database_schema_shape');
    const schemaHash=sha(JSON.stringify({tables:schema.tables,sequences:schema.sequences.map(({lastValue,isCalled,...definition})=>definition),schemaObjects:schema.schemaObjects,optionalTablesAbsent:schema.optionalTablesAbsent}));
    check(schemaHash===schema.schemaSha256&&schemaHash===summary.database?.schemaHash&&schemaHash===manifest.database?.schemaSha256&&manifest.database.isolation==='repeatable-read-read-only','snapshot_database_schema_hash');
    const rowsByTable=new Map(),receipts=[];let rows=0;const dataHash=createHash('sha256').update(JSON.stringify(schema.sequences)+'\n');
    for(const table of schema.tables){
      check(typeof table.name==='string'&&Array.isArray(table.columns)&&table.columns.length>0&&sha(JSON.stringify(table.columns))===table.columnSha256,'snapshot_database_columns');
      const cells=[],tableHash=createHash('sha256');let ended=false;
      for(const frame of frames.filter(frame=>(frame.type==='table-rows'||frame.type==='table-end')&&frame.table===table.name)){
        check(!ended,'snapshot_database_rows_after_end');if(frame.type==='table-rows'){
          check(frame.offset===cells.length&&Array.isArray(frame.cells)&&frame.cells.length>0,'snapshot_database_row_offset');
          for(const row of frame.cells){check(Array.isArray(row)&&row.length===table.columns.length&&row.every(cell=>cell===null||typeof cell==='string'),'snapshot_database_cells');cells.push(row);tableHash.update(JSON.stringify(row)+'\n');}
        }else{check(frame.rowCount===cells.length&&frame.columnSha256===table.columnSha256&&frame.dataSha256===tableHash.digest('hex'),'snapshot_database_table_receipt');const receipt={name:table.name,rowCount:frame.rowCount,dataSha256:frame.dataSha256,columnSha256:frame.columnSha256};receipts.push(receipt);dataHash.update(JSON.stringify(receipt)+'\n');ended=true;}
      }
      check(ended,'snapshot_database_missing_table_end');rowsByTable.set(table.name,{columns:table.columns.map(column=>column.name),cells});rows+=cells.length;
    }
    check(frames.filter(frame=>frame.type==='table-rows'||frame.type==='table-end').every(frame=>rowsByTable.has(frame.table))&&JSON.stringify(receipts)===JSON.stringify(manifest.database.tables)&&rows===manifest.database.totalRows&&rows===summary.database.rows&&schema.tables.length===summary.database.tables,'snapshot_database_complete_rows');
    const dataSha=dataHash.digest('hex');check(dataSha===manifest.database.dataSha256&&dataSha===summary.database.dataHash,'snapshot_database_data_hash');
    const records=(name)=>{const table=rowsByTable.get(name);check(!!table,'snapshot_required_private_table');return table.cells.map(cells=>Object.fromEntries(table.columns.map((column,index)=>[column,cells[index]])));};
    const owner=records('wb_users').find(row=>row.id===context.ownerId);check(owner?.email===state.identity.email&&typeof owner.password_hash==='string'&&owner.password_hash.length>20,'snapshot_fixture_owner_identity');
    const project=records('wb_records').find(row=>row.id===state.projectId);check(project?.kind==='projects'&&JSON.parse(project.data).body==='Persisted Linux fixture draft'&&project.revision==='2','snapshot_fixture_project_body');
    check(records('wb_record_versions').filter(row=>row.record_id===state.projectId).length===2&&records('wb_agents').some(row=>row.id===state.agent.id)&&records('wb_sessions').some(row=>row.user_id===context.ownerId),'snapshot_fixture_private_history_identity');
    const secret=records('wb_record_secrets').find(row=>row.record_id===state.snapshotSecretRecordId);check(secret&&typeof secret.encrypted==='string','snapshot_fixture_encrypted_secret');
    const [version,iv,tag,body]=secret.encrypted.split('.');check(version==='v1','snapshot_fixture_secret_version');const secretKey=createHash('sha256').update(masterKey).digest();let decoded;
    try{const inner=createDecipheriv('aes-256-gcm',secretKey,Buffer.from(iv,'base64url'));inner.setAuthTag(Buffer.from(tag,'base64url'));decoded=Buffer.concat([inner.update(Buffer.from(body,'base64url')),inner.final()]);check(JSON.parse(decoded.toString('utf8')).apiKey===state.snapshotSecretValue,'snapshot_fixture_secret_roundtrip');}finally{secretKey.fill(0);decoded?.fill(0);}
    const mediaStarts=frames.filter(frame=>frame.type==='media-file');check(mediaStarts.length===1&&mediaStarts[0].storageKey===state.assetStorageKey&&mediaStarts[0].assetIds?.includes(state.assetId)&&mediaStarts[0].association==='referenced','snapshot_fixture_media_reference');
    const chunks=frames.filter(frame=>frame.type==='media-chunk');check(chunks.length>0&&chunks.every((frame,index)=>frame.storageKey===state.assetStorageKey&&frame.index===index&&typeof frame.base64==='string'&&Buffer.from(frame.base64,'base64').toString('base64')===frame.base64),'snapshot_fixture_media_chunks');
    const original=Buffer.concat(chunks.map(frame=>Buffer.from(frame.base64,'base64'))),ends=frames.filter(frame=>frame.type==='media-file-end');check(sha(original)===state.imageHash&&ends.length===1&&ends[0].storageKey===state.assetStorageKey&&ends[0].size===original.length&&ends[0].sha256===state.imageHash&&ends[0].chunks===chunks.length,'snapshot_fixture_original_sha');
    check(manifest.media?.complete===true&&manifest.media.kind==='reader-workbench-source-media'&&manifest.media.fileCount===1&&manifest.media.referencedFiles===1&&manifest.media.totalBytes===original.length&&summary.media.files===1&&summary.media.bytes===original.length,'snapshot_fixture_media_complete_manifest');
    check(frames.every(frame=>['capture-context','database-schema','table-rows','table-end','media-file','media-chunk','media-file-end','archive-manifest'].includes(frame.type))&&frames.filter(frame=>frame.type==='capture-context'||frame.type==='archive-manifest').length===2,'snapshot_complete_known_frame_types');
    return {verified:true,mode:'rehearsal',cutoverFrozen:false,cipherSha256:summary.archive.cipherHash,plaintextSha256:summary.archive.plainHash,archiveBytes:bytes.length,frames:frames.length,databaseTables:schema.tables.length,databaseRows:rows,databaseSchemaSha256:schemaHash,databaseDataSha256:dataSha,fixturePrivateHistoryVerified:true,fixtureSecretRoundtripVerified:true,mediaFiles:1,originalSha256:state.imageHash,fixtureOnly:true};
  }catch(error){if(error?.fixtureCode)throw error;throw Object.assign(new Error('Formal image fixture guard: snapshot_archive_authentication_or_format'),{fixtureCode:'snapshot_archive_authentication_or_format'});}
  finally{plaintext?.fill(0);key?.fill(0);seed?.fill(0);}
}

export async function verifyFormalSourceSnapshot(options,state,masterKey){
  const origin=new URL(options.origin);check(origin.protocol==='http:'&&origin.hostname==='127.0.0.1'&&[5589,5590].includes(Number(origin.port))&&origin.origin===options.origin&&origin.pathname==='/'&&!origin.username&&!origin.password&&!origin.search&&!origin.hash&&options.origin===options.originHeader,'snapshot_fixture_loopback_origin');
  const request=async(path,method='GET',body,auth='owner')=>{
    check(path==='/api/workbench/source-snapshots'||path==='/api/workbench/records/projects'||/^\/api\/workbench\/source-snapshots\?id=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(path),'snapshot_fixed_fixture_path');
    const response=await fetch(options.origin+path,{method,redirect:'error',signal:AbortSignal.timeout(90000),headers:{origin:options.originHeader,...(auth==='owner'?{cookie:state.cookie}:auth==='agent'?{authorization:'Bearer '+state.agent.token}:{}),...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    const length=response.headers.get('content-length');check(length===null||(/^\d+$/.test(length)&&Number(length)<=32*1024*1024),'snapshot_http_body_limit');const chunks=[];let size=0;try{for await(const chunk of response.body||[]){size+=chunk.length;check(size<=32*1024*1024,'snapshot_http_body_limit');chunks.push(chunk);}}catch(error){try{await response.body?.cancel();}catch{}throw error;}const bytes=Buffer.concat(chunks);let value;try{value=JSON.parse(new TextDecoder().decode(bytes));}catch{}return {status:response.status,headers:response.headers,bytes,value};
  };
  for(const auth of ['anonymous','agent'])for(const method of ['GET','POST']){const response=await request('/api/workbench/source-snapshots',method,method==='POST'?{}:undefined,auth);check(response.status===(auth==='anonymous'?401:403),'snapshot_'+auth+'_'+method.toLowerCase()+'_denied');}
  const secretValue='fixture-only-'+randomBytes(24).toString('hex');let response=await request('/api/workbench/records/projects','POST',{data:{title:'Isolated snapshot encrypted-secret fixture',body:'No connector or model is configured'},secrets:{apiKey:secretValue}});check(response.status===201&&typeof response.value?.item?.id==='string','snapshot_fixture_secret_record');
  const fixtureState={...state,snapshotSecretRecordId:response.value.item.id,snapshotSecretValue:secretValue};
  response=await request('/api/workbench/source-snapshots','POST',{});check(response.status===201&&response.value?.item,'snapshot_owner_create');const summary=response.value.item;
  check(typeof summary.id==='string'&&summary.downloadUrl==='/api/workbench/source-snapshots?id='+summary.id,'snapshot_server_download_url');
  for(const auth of ['anonymous','agent']){const denied=await request(summary.downloadUrl,'GET',undefined,auth);check(denied.status===(auth==='anonymous'?401:403),'snapshot_'+auth+'_download_denied');}
  const listed=await request('/api/workbench/source-snapshots');check(listed.status===200&&listed.value?.items?.length===1&&listed.value.items[0].id===summary.id,'snapshot_owner_list');
  response=await request(summary.downloadUrl);check(response.status===200&&response.headers.get('content-type')==='application/octet-stream'&&/private.*no-store/.test(response.headers.get('cache-control')||'')&&response.headers.get('x-content-type-options')==='nosniff'&&response.headers.get('referrer-policy')==='no-referrer'&&response.headers.get('content-disposition')==='attachment; filename="reader-private-snapshot-'+summary.id+'.rwbs"','snapshot_owner_private_download_headers');
  try{return {...verifyFormalSnapshotArchive(response.bytes,masterKey,summary,fixtureState),anonymousStatus:401,agentStatus:403,ownerCreateStatus:201,ownerDownloadStatus:200};}finally{response.bytes.fill(0);}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  (async()=>{const options=parseFormalRuntimeOptions(process.argv.slice(2));if(options.mode==='plan'){const identity=options.candidateEvidence?await loadFormalRuntimeCandidateEvidence(options.candidateEvidence):null;console.log(JSON.stringify(identity?{...formalImageRuntimePlan,image:identity.id,sourceCommit:identity.commit,buildId:identity.buildId,buildFixture:identity.buildFixture,sourceSha256:identity.sourceSha,candidateEvidenceSha256:identity.evidenceSha256,candidateMode:true,ownerSnapshotRequired:true,sourceSnapshotModules:identity.snapshotModules}:formalImageRuntimePlan,null,2));}else{const report=await executeFormalImageRuntime(options);console.log(JSON.stringify(report,null,2));if(!report.formalDockerImageVerified)process.exitCode=1;}})().catch(error=>{console.error(JSON.stringify({phase:'options_or_preparation_failed',code:formalRuntimeFailureCode(error)}));process.exitCode=1;});
}
