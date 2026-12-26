/** Plan/prepare/explicitly execute a bounded Linux smoke fixture on reader-host.example.invalid. */
import {spawn,execFile as execFileCallback} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomBytes} from 'node:crypto';
import {copyFile,lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createServer} from 'node:net';

const repository=resolve(dirname(fileURLToPath(import.meta.url)),'..'),executeFile=promisify(execFileCallback);
const localPrefix='reader-linux-runtime-',localMarker='.reader-linux-runtime-fixture',label='uk.co.jintao.reader-linux-fixture';
const sshHost='reader-host.example.invalid',nodeImage='node:22-alpine',pgImage='postgres:16-alpine';
const check=(condition,code)=>{if(!condition)throw new Error('Linux runtime fixture guard failed: '+code);};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
/** @param {Record<string,string|undefined>} [source] */
export const linuxRuntimeCommandEnvironment=(source=process.env)=>Object.fromEntries(Object.entries(source).filter(([key])=>/^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|COMSPEC|PATHEXT|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMDRIVE|PROGRAMDATA|ALLUSERSPROFILE|LANG)$/i.test(key)||/^LC_/.test(key)));
const cleanEnvironment=()=>linuxRuntimeCommandEnvironment();
export const linuxRuntimePlan={mode:'plan-only',host:sshHost,fixtureOnly:true,productionDataUsed:false,platformWrites:0,remoteResourcesStarted:false,independentSupportArchive:true,pythonTestsSeparate:true,posixSymlinkProbe:true,networkInternal:false,privateBridgeIsolated:true,
  runtimeLimits:{web:{memoryMiB:512,cpu:.65},postgres:{memoryMiB:256,cpu:.35},installer:{memoryMiB:512,cpu:.75,serial:true}},
  steps:['Build-ID-gated allowlist archive of standalone JavaScript, static files and runtime support; exclude Windows node_modules and private paths','Use a new marked /tmp tree, new labeled containers/networks/volumes and a verified free loopback port','Transfer only the two Hermes Python files and their manifest in a separate support archive; run isolated stdlib unit fixtures including POSIX token permissions','Install lockfile production dependencies inside the cached Linux node:22-alpine with bounded npm ci and no lifecycle scripts','Start only fixture PG16 and production web on a dedicated private bridge, verify host loopback accessibility, then use an SSH loopback tunnel for HTTP/SDK MCP checks','Probe the one uploaded PNG with a controlled symlink only inside the new fixture media volume, restore in finally and verify the original hash','Use the same new fixture Agent token for all three Hermes CLI roles, then verify server actor history, health and idempotent receipts','Recreate both containers with the same fresh fixture PG/media volumes and remove the bootstrap token; verify persistence and revocation','Verify each fixture label before stopping/removing only its resources, then validate the exact marked temporary root before removal'],
  notProven:['The formal Dockerfile build, its nextjs user/UID or final image','Production domain, production database/media volumes, real platform/model access or operational Agent wiring']};

export function parseLinuxRuntimeOptions(args){
  const options={mode:'plan',buildDir:'.next-verification',expectedBuildId:'',port:5589};
  let selected=false;
  for(const arg of args){
    if(['--plan','--prepare','--execute'].includes(arg)){check(!selected,'one_mode_only');selected=true;options.mode=arg.slice(2);}
    else if(arg.startsWith('--build-dir='))options.buildDir=arg.slice(12);
    else if(arg.startsWith('--build-id='))options.expectedBuildId=arg.slice(11);
    else if(arg.startsWith('--port='))options.port=Number(arg.slice(7));
    else throw new Error('Only --plan, --prepare, --execute, --build-dir, --build-id and --port are accepted.');
  }
  check(['.next','.next-verification'].includes(options.buildDir),'known_build_directory');
  check([5589,5590].includes(options.port),'fixture_port_allowlist');
  check(!options.expectedBuildId||/^[A-Za-z0-9_-]{6,128}$/.test(options.expectedBuildId),'build_id_format');
  check(options.mode!=='execute'||!!options.expectedBuildId,'execution_requires_explicit_build_id');
  return options;
}
export function fixtureNames(id){
  check(/^[a-f0-9]{24}$/.test(id),'fixture_id');const prefix='reader-linux-fixture-'+id;
  return {id,prefix,root:'/tmp/'+prefix,install:prefix+'-install',migrate:prefix+'-migrate',web:prefix+'-web',pg:prefix+'-pg',network:prefix+'-internal',egress:prefix+'-install-net',pgVolume:prefix+'-pg-data',mediaVolume:prefix+'-media'};
}
/** @typedef {{phase:string,fixtureId:string,root:string,expectedBuildId:string,ok?:boolean,resourcesStarted?:boolean,remotePort?:number,lastCompletedPhase?:string,failureCodes?:string[]}} LinuxFixtureDiagnostic */
/** Whitelisted diagnostic context: never serialize errors, environments or request state.
 * @returns {LinuxFixtureDiagnostic}
 */
export function linuxFixtureDiagnostic(phase,names,expectedBuildId,extra={}){
  check(/^[a-z0-9_]{1,90}$/.test(phase)&&/^[A-Za-z0-9_-]{6,128}$/.test(expectedBuildId),'diagnostic_format');
  const canonical=fixtureNames(names.id);check(names.root===canonical.root,'diagnostic_fixture_root');
  const result={phase,fixtureId:canonical.id,root:canonical.root,expectedBuildId};
  if(typeof extra.ok==='boolean')result.ok=extra.ok;
  if(typeof extra.resourcesStarted==='boolean')result.resourcesStarted=extra.resourcesStarted;
  if([5589,5590].includes(extra.remotePort))result.remotePort=extra.remotePort;
  if(typeof extra.lastCompletedPhase==='string'&&/^[a-z0-9_]{1,90}$/.test(extra.lastCompletedPhase))result.lastCompletedPhase=extra.lastCompletedPhase;
  if(Array.isArray(extra.failureCodes)&&extra.failureCodes.every(code=>/^[a-z0-9_]{1,90}$/.test(code)))result.failureCodes=[...extra.failureCodes];
  return result;
}
export class LinuxFixtureExecutionError extends Error{
  constructor(phase,names,expectedBuildId,lastCompletedPhase,failureCodes=[]){
    super('Linux runtime fixture did not complete; fixture '+names.id+' at '+names.root+'.');this.name='LinuxFixtureExecutionError';
    this.diagnostic=linuxFixtureDiagnostic(phase,names,expectedBuildId,{lastCompletedPhase,failureCodes});
  }
}
export function safeLinuxFailureCode(error){
  const message=error instanceof Error?error.message:'';
  const own=message.match(/^(?:Linux HTTP fixture assertion failed: |Linux runtime fixture guard failed: )([a-z0-9_/]{1,90})$/);
  if(own)return own[1].replaceAll('/','_');
  if(message==='Linux fixture SSH stage failed; remote output withheld.')return 'remote_stage_failed';
  if(/^Linux fixture command failed: (ssh|scp|tar); child output withheld\.$/.test(message))return message.match(/failed: (\w+)/)[1]+'_command_failed';
  return 'runtime_stage_failed';
}
export function productionContainerReadScript(){
  return 'docker container inspect --format '+quote('{"name":{{json .Name}},"containerId":{{json .Id}},"image":{{json .Image}},"running":{{.State.Running}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}"not-configured"{{end}}}')+' reader-web-1 reader-postgres-1';
}
export function parseProductionContainerSnapshot(output){
  const names=['reader-web-1','reader-postgres-1'],rows=output.trim().split('\n').map(line=>JSON.parse(line));
  check(rows.length===2&&rows.every(row=>Object.keys(row).sort().join(',')==='containerId,health,image,name,running'),'production_snapshot_fields_only');
  return names.map(name=>{
    const matches=rows.filter(row=>row.name==='/'+name||row.name===name);check(matches.length===1,'production_snapshot_exact_names');const row=matches[0];
    check(/^[a-f0-9]{64}$/.test(row.containerId)&&/^sha256:[a-f0-9]{64}$/.test(row.image)&&typeof row.running==='boolean'&&['healthy','unhealthy','starting','not-configured'].includes(row.health),'production_snapshot_values');
    return {name,containerId:row.containerId,image:row.image,running:row.running,health:row.health};
  });
}
export function sameProductionContainers(before,after){return JSON.stringify(before)===JSON.stringify(after);}
async function observeProductionContainers(){return {observedAt:new Date().toISOString(),containers:parseProductionContainerSnapshot(await ssh(productionContainerReadScript()))};}
export function allowedLinuxArchivePath(path,buildDir){
  if(!['.next','.next-verification'].includes(buildDir)||typeof path!=='string'||path.includes('\\')||path.startsWith('/')||path.split('/').some(part=>!part||part==='.'||part==='..'||/^(\.env.*|\.git|node_modules|var|qa|tests|test-results)$/.test(part)))return false;
  return ['server.js','package.json','package-lock.json','linux-runtime-artifacts.json','scripts/migrate.mjs','scripts/migrate-workbench.mjs','scripts/migrate-deployment.mjs','src/lib/workbench/schema-sql.mjs','docs/scheduler-meta.json','docs/sources.json','docs/SCHEDULER_TASK_ID.txt'].includes(path)||[buildDir+'/','public/','data/'].some(prefix=>path.startsWith(prefix));
}
export async function assertLinuxLocalRoot(root){
  const actual=await realpath(root),temporary=await realpath(tmpdir());
  check(dirname(actual).toLowerCase()===temporary.toLowerCase()&&basename(actual).startsWith(localPrefix),'marked_local_temp_parent');
  const info=await lstat(join(actual,localMarker));check(info.isFile()&&!info.isSymbolicLink()&&(await readFile(join(actual,localMarker),'utf8'))==='reader-linux-runtime-local-v1\n','marked_local_temp_file');return actual;
}
export function allowedLinuxSupportPath(path){return ['client.py','test_client.py','linux-support-artifacts.json'].includes(path);}
export async function prepareLinuxSupportArchive(root){
  await assertLinuxLocalRoot(root);const directory=join(root,'hermes-support'),files=[];await mkdir(directory);
  for(const name of ['client.py','test_client.py']){
    check(allowedLinuxSupportPath(name),'support_allowlist');const source=join(repository,'integration','hermes',name),info=await lstat(source);
    check(info.isFile()&&!info.isSymbolicLink()&&info.size<=300000,'support_regular_bounded_source');const bytes=await readFile(source);await writeFile(join(directory,name),bytes,{flag:'wx',mode:0o600});
    check(sha(await readFile(source))===sha(bytes),'support_source_unchanged');files.push({path:name,bytes:bytes.length,sha256:sha(bytes)});
  }
  await writeFile(join(directory,'linux-support-artifacts.json'),JSON.stringify({version:1,purpose:'isolated-hermes-cli-and-unit-fixtures',productionArtifact:false,files},null,2)+'\n',{flag:'wx',mode:0o600});
  const archive=join(root,'linux-hermes-support.tar');await command('tar',['--format=ustar','-cf',archive,'-C',directory,'.']);const bytes=await readFile(archive);check(bytes.length<=1000000,'bounded_support_archive');
  return {archive,archiveSha256:sha(bytes),archiveBytes:bytes.length,files};
}
async function command(file,args,{timeout=60000,cwd=repository}={}){
  try{return (await executeFile(file,args,{cwd,env:cleanEnvironment(),timeout,maxBuffer:1_000_000,windowsHide:true})).stdout.trim();}
  catch{throw new Error('Linux fixture command failed: '+basename(file)+'; child output withheld.');}
}
async function ssh(script,timeout=60000){
  return new Promise((yes,no)=>{
    const child=spawn('ssh',['-T','-o','BatchMode=yes','-o','ConnectTimeout=10','-o','ServerAliveInterval=15',sshHost,'sh -s'],{env:cleanEnvironment(),windowsHide:true,stdio:['pipe','pipe','pipe']});
    let output='',settled=false;const timer=setTimeout(()=>{child.kill();finish(false);},timeout);
    function finish(ok){if(settled)return;settled=true;clearTimeout(timer);ok?yes(output.trim()):no(new Error('Linux fixture SSH stage failed; remote output withheld.'));}
    child.stdout.on('data',data=>{if(output.length<1_000_000)output+=data;else child.kill();});child.stderr.on('data',()=>{});child.on('error',()=>finish(false));child.on('close',code=>finish(code===0));child.stdin.on('error',()=>{});child.stdin.end('set -eu\n'+script+'\n');
  });
}
export async function prepareLinuxRuntime(options){
  check(['prepare','execute'].includes(options.mode)&&['.next','.next-verification'].includes(options.buildDir),'preparation_options');
  const build=join(repository,options.buildDir),buildId=(await readFile(join(build,'BUILD_ID'),'utf8')).trim();check(/^[A-Za-z0-9_-]{6,128}$/.test(buildId),'actual_build_id');check(!options.expectedBuildId||buildId===options.expectedBuildId,'expected_current_build');
  const root=await realpath(await mkdtemp(join(tmpdir(),localPrefix)));await writeFile(join(root,localMarker),'reader-linux-runtime-local-v1\n',{flag:'wx',mode:0o600});await assertLinuxLocalRoot(root);
  const payload=join(root,'runtime'),files=[];let bytes=0;
  try{
    await mkdir(payload);
    async function copy(from,to){
      const info=await lstat(from);check(!info.isSymbolicLink(),'archive_no_source_symlinks');
      if(info.isDirectory()){await mkdir(join(payload,to),{recursive:true});for(const name of (await readdir(from)).sort())await copy(join(from,name),to+'/'+name);return;}
      check(info.isFile()&&allowedLinuxArchivePath(to,options.buildDir),'archive_allowlisted_regular_file');bytes+=info.size;check(bytes<=256*1024*1024&&files.length<10000,'archive_size_and_count');
      await mkdir(dirname(join(payload,to)),{recursive:true});await copyFile(from,join(payload,to));files.push({path:to,bytes:info.size,sha256:sha(await readFile(from))});
    }
    const standalone=join(build,'standalone');await copy(join(standalone,'server.js'),'server.js');await copy(join(standalone,options.buildDir),options.buildDir);await copy(join(build,'static'),options.buildDir+'/static');
    for(const path of ['package.json','package-lock.json','public','data','scripts/migrate.mjs','scripts/migrate-workbench.mjs','scripts/migrate-deployment.mjs','src/lib/workbench/schema-sql.mjs','docs/scheduler-meta.json','docs/sources.json','docs/SCHEDULER_TASK_ID.txt'])await copy(join(repository,path),path);
    check(new Set(files.map(file=>file.path)).size===files.length,'archive_unique_paths');
    check((await readFile(join(build,'BUILD_ID'),'utf8')).trim()===buildId&&(await readFile(join(payload,options.buildDir,'BUILD_ID'),'utf8')).trim()===buildId,'build_unchanged_while_packing');
    const manifest={version:1,buildId,buildDirectory:options.buildDir,productionDataUsed:false,windowsNodeModulesIncluded:false,packageLockSha256:files.find(file=>file.path==='package-lock.json').sha256,files};
    await writeFile(join(payload,'linux-runtime-artifacts.json'),JSON.stringify(manifest,null,2)+'\n',{mode:0o644});
    const archive=join(root,'linux-runtime.tar');await command('tar',['--format=ustar','-cf',archive,'-C',payload,'.'],{timeout:60000});
    const archiveInfo=await lstat(archive);check(archiveInfo.isFile()&&archiveInfo.size<=270*1024*1024,'archive_bounded');
    const support=await prepareLinuxSupportArchive(root);
    return {root,archive,buildId,buildDirectory:options.buildDir,archiveSha256:sha(await readFile(archive)),fileCount:files.length+1,unpackedBytes:bytes,archiveBytes:archiveInfo.size,packageLockSha256:manifest.packageLockSha256,support};
  }catch(error){await assertLinuxLocalRoot(root);await rm(root,{recursive:true,force:false});throw error;}
}
function remoteGuard(names){return `root=${quote(names.root)}
test ! -L "$root"
test "$(realpath -- "$root")" = ${quote(names.root)}
test "$(dirname -- "$root")" = /tmp
test -f "$root/${localMarker}"; test ! -L "$root/${localMarker}"
test "$(cat "$root/${localMarker}")" = ${quote('reader-linux-runtime-remote-v1:'+names.id)}`;}
const containerLimit=(cpu,memory)=>`--cpus=${cpu} --memory=${memory}m --memory-swap=${memory}m --pids-limit=128 --security-opt=no-new-privileges`;
function labelArgument(names){return '--label '+quote(label+'='+names.id);}
function fixtureContainerGuard(names,name){
  check([names.install,names.migrate,names.web,names.pg].includes(name),'known_fixture_container');
  return `test "$(docker container inspect --format ${quote('{{index .Config.Labels "'+label+'"}}')} ${quote(name)})" = ${quote(names.id)}`;
}
export function assetSymlinkNodeProgram(storageKey,expectedSha,mode){
  check(typeof storageKey==='string'&&typeof expectedSha==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.png$/.test(storageKey)&&/^[a-f0-9]{64}$/.test(expectedSha)&&['link','restore'].includes(mode),'fixture_png_symlink_arguments');
  return `import {lstat,realpath,readFile,readlink,rename,symlink,unlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const root='/app/var/media',key=${JSON.stringify(storageKey)},expected=${JSON.stringify(expectedSha)},mode=${JSON.stringify(mode)},target='/app/package.json';
const file=root+'/'+key,backup=file+'.linux-fixture-original';
const check=(value,code)=>{if(!value)throw new Error('Fixture symlink guard: '+code);};
const info=async(path)=>{try{return await lstat(path);}catch(error){if(error.code==='ENOENT')return null;throw error;}};
const digest=async(path)=>createHash('sha256').update(await readFile(path)).digest('hex');
check(process.env.WB_MEDIA_DIR===root&&await realpath(root)===root,'exact_fixture_media_root');
check((await lstat(root)).isDirectory()&&!(await lstat(root)).isSymbolicLink(),'regular_media_directory');
const original=async(path)=>{const stat=await info(path);check(stat&&stat.isFile()&&!stat.isSymbolicLink()&&await digest(path)===expected,'exact_png_original');};
async function restore(){
  const saved=await info(backup);if(!saved){await original(file);return;}
  await original(backup);const current=await info(file);
  if(current){check(current.isSymbolicLink()&&await readlink(file)===target,'only_fixture_created_symlink');await unlink(file);}
  await rename(backup,file);await original(file);
}
if(mode==='restore'){await restore();}
else{
  await original(file);check(!(await info(backup)),'backup_must_be_new');const destination=await info(target);check(destination&&destination.isFile()&&!destination.isSymbolicLink()&&await realpath(target)===target,'controlled_package_target');
  let moved=false;try{await rename(file,backup);moved=true;await symlink(target,file);}catch(error){if(moved)await restore();throw error;}
}
console.log(JSON.stringify({mode,ok:true}));`;
}
export function assetSymlinkScript(names,storageKey,expectedSha,mode){
  check(JSON.stringify(names)===JSON.stringify(fixtureNames(names.id)),'canonical_symlink_fixture');const program=assetSymlinkNodeProgram(storageKey,expectedSha,mode);
  return `${remoteGuard(names)}
${fixtureContainerGuard(names,names.web)}
test "$(docker volume inspect --format ${quote('{{index .Labels "'+label+'"}}')} ${quote(names.mediaVolume)})" = ${quote(names.id)}
test "$(docker inspect --format ${quote('{{range .Mounts}}{{if eq .Destination "/app/var/media"}}{{.Name}}{{end}}{{end}}')} ${quote(names.web)})" = ${quote(names.mediaVolume)}
docker exec --user 1000:1000 -i ${quote(names.web)} node --input-type=module <<'READER_FIXTURE_SYMLINK_NODE'
${program}
READER_FIXTURE_SYMLINK_NODE`;
}
export function hermesUnitPythonProgram(names){
  check(JSON.stringify(names)===JSON.stringify(fixtureNames(names.id)),'canonical_support_fixture');
  return `import contextlib,io,json,os,pathlib,sys,unittest
root=pathlib.Path(${JSON.stringify(names.root+'/support')})
class Result(unittest.TextTestResult):
    def __init__(self,*args,**kwargs):
        super().__init__(*args,**kwargs); self.passed_ids=[]
    def addSuccess(self,test):
        self.passed_ids.append(test.id()); super().addSuccess(test)
stream=io.StringIO()
with contextlib.redirect_stdout(stream),contextlib.redirect_stderr(stream):
    suite=unittest.defaultTestLoader.discover(str(root),pattern='test_client.py')
    result=unittest.TextTestRunner(stream=stream,verbosity=0,resultclass=Result).run(suite)
permission=any(name.endswith('.test_linux_token_file_requires_current_owner_and_private_mode') for name in result.passed_ids)
print(json.dumps({'group':'hermes-python-unit','platform':os.name,'pythonVersion':sys.version.split()[0],'tests':result.testsRun,'passed':len(result.passed_ids),'failures':len(result.failures),'errors':len(result.errors),'skipped':len(result.skipped),'posixTokenPermissionsPassed':permission,'successful':result.wasSuccessful()}))`;
}
export function writeHermesFixtureCredentialsScript(names,port,token){
  check(JSON.stringify(names)===JSON.stringify(fixtureNames(names.id))&&[5589,5590].includes(port)&&typeof token==='string'&&/^rwb_[A-Za-z0-9_-]{32,128}$/.test(token),'hermes_fixture_credentials');
  return `${remoteGuard(names)}
umask 077
test ! -e "$root/bridge-fixture.token"; test ! -e "$root/bridge-fixture.json"
printf '%s\n' ${quote(token)} > "$root/bridge-fixture.token"
cat > "$root/bridge-fixture.json" <<'READER_FIXTURE_BRIDGE_CONFIG'
${JSON.stringify({base_url:'http://127.0.0.1:'+port,token_file:names.root+'/bridge-fixture.token',timeout_seconds:20})}
READER_FIXTURE_BRIDGE_CONFIG
chmod 600 "$root/bridge-fixture.token" "$root/bridge-fixture.json"`;
}
export function hermesReportsPythonProgram(names){
  check(JSON.stringify(names)===JSON.stringify(fixtureNames(names.id)),'canonical_bridge_fixture');
  return `import datetime,json,pathlib,subprocess,sys
root=pathlib.Path(${JSON.stringify(names.root)}); client=root/'support'/'client.py'; config=root/'bridge-fixture.json'; reports=[]
for role in ('reader-digest','content-ops','x-ops'):
    data={'title':'Isolated Linux bridge '+role,'status':'completed','observedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'captureMode':'historical','outputSummary':'Local HTTP fixture contract only; no actual Hermes or model execution.'}
    path=root/('report-'+role+'.json'); path.write_text(json.dumps(data),encoding='utf-8'); path.chmod(0o600)
    command=[sys.executable,'-I','-B',str(client),'--config',str(config),'report','--role',role,'--data-file',str(path),'--idempotency-key','linux-fixture-report-001']
    values=[]
    for attempt in range(2):
        completed=subprocess.run(command,capture_output=True,text=True,timeout=30)
        if completed.returncode!=0: raise SystemExit(2)
        try: values.append(json.loads(completed.stdout)['item'])
        except (ValueError,KeyError,TypeError): raise SystemExit(2)
    first,second=values
    if first.get('data',{}).get('role')!=role or second.get('data',{}).get('role')!=role: raise SystemExit(2)
    reports.append({'role':role,'id':first.get('id'),'revision':first.get('revision'),'repeatedId':second.get('id'),'repeatedRevision':second.get('revision')})
print(json.dumps({'reports':reports,'actualHermesCalled':False}))`;
}
export function linuxCleanupScript(names){
  check(JSON.stringify(names)===JSON.stringify(fixtureNames(names.id)),'canonical_fixture_names');
  const containers=[names.web,names.pg,names.migrate,names.install].map(name=>`if docker container inspect ${quote(name)} >/dev/null 2>&1; then
${fixtureContainerGuard(names,name)}
docker container rm -f ${quote(name)} >/dev/null
if docker container inspect ${quote(name)} >/dev/null 2>&1; then exit 41; fi
fi`).join('\n');
  const auxiliary=[['network',names.network],['network',names.egress],['volume',names.pgVolume],['volume',names.mediaVolume]].map(([kind,name])=>`if docker ${kind} inspect ${quote(name)} >/dev/null 2>&1; then
test "$(docker ${kind} inspect --format ${quote('{{index .Labels "'+label+'"}}')} ${quote(name)})" = ${quote(names.id)}
docker ${kind} rm ${quote(name)} >/dev/null
fi`).join('\n');
  return `test "$(docker info --format '{{.OSType}}')" = linux
if test ! -e ${quote(names.root)}; then
for name in ${[names.web,names.pg,names.migrate,names.install].map(quote).join(' ')}; do if docker container inspect "$name" >/dev/null 2>&1; then exit 42; fi; done
for name in ${[names.network,names.egress].map(quote).join(' ')}; do if docker network inspect "$name" >/dev/null 2>&1; then exit 42; fi; done
for name in ${[names.pgVolume,names.mediaVolume].map(quote).join(' ')}; do if docker volume inspect "$name" >/dev/null 2>&1; then exit 42; fi; done
exit 0
fi
${remoteGuard(names)}
${containers}
${auxiliary}
${remoteGuard(names)}
rm -rf -- "$root"`;
}
function pgStart(names){return `docker run --pull=never -d --name ${quote(names.pg)} ${labelArgument(names)} --network ${quote(names.network)} ${containerLimit(.35,256)} --env-file "$root/pg.env" --mount ${quote('type=volume,source='+names.pgVolume+',target=/var/lib/postgresql/data')} ${pgImage} >/dev/null
${fixtureContainerGuard(names,names.pg)}
ready=0; for attempt in $(seq 1 60); do if docker exec ${quote(names.pg)} pg_isready -q -U reader_linux_fixture -d reader_linux_fixture; then ready=1; break; fi; sleep 1; done; test "$ready" = 1`;}
function webStart(names,port,withoutBootstrap){return `docker run --pull=never -d --name ${quote(names.web)} ${labelArgument(names)} --network ${quote(names.network)} ${containerLimit(.65,512)} --user 1000:1000 --read-only --tmpfs=/tmp:rw,nosuid,size=33554432 --env-file "$root/${withoutBootstrap?'web-restarted':'web'}.env" --mount ${quote('type=bind,source='+names.root+'/runtime,target=/app,readonly')} --mount ${quote('type=volume,source='+names.mediaVolume+',target=/app/var/media')} --publish 127.0.0.1:${port}:3000 --workdir /app --health-cmd ${quote("node -e \"fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"")} --health-interval=2s --health-timeout=2s --health-retries=30 --health-start-period=10s ${nodeImage} node server.js >/dev/null
${fixtureContainerGuard(names,names.web)}
ready=0; for attempt in $(seq 1 90); do state=$(docker inspect --format '{{.State.Health.Status}}' ${quote(names.web)}); if test "$state" = healthy; then ready=1; break; fi; if test "$(docker inspect --format '{{.State.Running}}' ${quote(names.web)})" != true; then break; fi; sleep 1; done; test "$ready" = 1`;}
function resourceProof(names){return `docker inspect --format ${quote('{"Memory":{{.HostConfig.Memory}},"MemorySwap":{{.HostConfig.MemorySwap}},"NanoCpus":{{.HostConfig.NanoCpus}},"NetworkMode":{{json .HostConfig.NetworkMode}},"PortBindings":{{json .HostConfig.PortBindings}},"ActualPorts":{{json .NetworkSettings.Ports}},"ReadonlyRootfs":{{.HostConfig.ReadonlyRootfs}},"ImageId":{{json .Image}}}')} ${quote(names.web)} ${quote(names.pg)}`;}
async function unusedLocalPort(){const server=createServer();await new Promise((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});const port=server.address().port;await new Promise((yes,no)=>server.close(error=>error?no(error):yes()));return port;}
async function stopTunnel(child){
  if(!child||child.exitCode!==null||child.signalCode)return;child.kill();for(let i=0;i<40&&child.exitCode===null&&!child.signalCode;i++)await new Promise(resolve=>setTimeout(resolve,100));check(child.exitCode!==null||child.signalCode,'ssh_tunnel_stopped');
}
export async function executeLinuxRuntime(options){
  check(options.mode==='execute'&&/^[A-Za-z0-9_-]{6,128}$/.test(options.expectedBuildId)&&[5589,5590].includes(options.port),'explicit_linux_execution');
  const names=fixtureNames(randomBytes(12).toString('hex')),phases=[];
  const diagnostic=(name,extra={})=>process.stderr.write(JSON.stringify(linuxFixtureDiagnostic(name,names,options.expectedBuildId,extra))+'\n');
  const phase=name=>{phases.push(name);diagnostic(name,{ok:true});};
  let prepared,remoteAttempted=false,tunnel,report,cleanupSucceeded=false,productionBefore;
  try{
    diagnostic('fixture_scope',{remotePort:options.port,resourcesStarted:false});
    const {firstLinuxSmokePhase,restartedLinuxSmokePhase,verifyLinuxSymlinkResponse,verifyLinuxOriginalRestored,verifyLinuxHermesReports,linuxFixtureHealthProbe}=await import('./linux-runtime-smoke-client.mjs');
    prepared=await prepareLinuxRuntime(options);phase('local_allowlist_preparation');
    productionBefore=await observeProductionContainers();
    process.stderr.write(JSON.stringify({...linuxFixtureDiagnostic('production_boundary_before',names,options.expectedBuildId),snapshot:productionBefore})+'\n');
    check(productionBefore.containers.every(row=>row.running&&row.health==='healthy'),'production_baseline_running_healthy');phase('production_container_identity_before');
    remoteAttempted=true;
    await ssh(`for utility in docker tar sha256sum realpath timeout ss; do command -v "$utility" >/dev/null; done
test "$(docker info --format '{{.OSType}}')" = linux
test "$(df -Pk /tmp | awk 'NR==2 {print $4}')" -ge 4194304
test "$(awk '/^MemAvailable:/ {print $2}' /proc/meminfo)" -ge 1048576
if test -n "$(ss -H -ltn 'sport = :${options.port}')"; then exit 31; fi
docker image inspect ${nodeImage} >/dev/null; docker image inspect ${pgImage} >/dev/null
test ! -e ${quote(names.root)}
umask 077; mkdir ${quote(names.root)}
printf '%s\n' ${quote('reader-linux-runtime-remote-v1:'+names.id)} > ${quote(names.root+'/'+localMarker)}
mkdir ${quote(names.root+'/runtime')} ${quote(names.root+'/cache')}
chmod 755 ${quote(names.root+'/runtime')}`);phase('remote_preflight_and_exact_new_marker');
    await command('scp',['-q','-o','BatchMode=yes','-o','ConnectTimeout=10',prepared.archive,sshHost+':'+names.root+'/linux-runtime.tar'],{timeout:180000});
    await command('scp',['-q','-o','BatchMode=yes','-o','ConnectTimeout=10',prepared.support.archive,sshHost+':'+names.root+'/linux-hermes-support.tar'],{timeout:60000});
    await ssh(`${remoteGuard(names)}
test "$(sha256sum "$root/linux-runtime.tar" | cut -d ' ' -f 1)" = ${quote(prepared.archiveSha256)}
tar --no-same-owner --no-same-permissions -xf "$root/linux-runtime.tar" -C "$root/runtime"
test -z "$(find "$root/runtime" -type l -print -quit)"
find "$root/runtime" -type d -exec chmod 755 {} +
find "$root/runtime" -type f -exec chmod 644 {} +
test "$(cat "$root/runtime/${options.buildDir}/BUILD_ID")" = ${quote(prepared.buildId)}
docker network create ${labelArgument(names)} ${quote(names.egress)} >/dev/null
docker network create ${labelArgument(names)} ${quote(names.network)} >/dev/null
docker volume create ${labelArgument(names)} ${quote(names.pgVolume)} >/dev/null
docker volume create ${labelArgument(names)} ${quote(names.mediaVolume)} >/dev/null`);phase('allowlist_archive_verified_and_fresh_resources');
    const pythonTests=JSON.parse(await ssh(`${remoteGuard(names)}
command -v python3 >/dev/null
test "$(sha256sum "$root/linux-hermes-support.tar" | cut -d ' ' -f 1)" = ${quote(prepared.support.archiveSha256)}
mkdir "$root/support"
tar --no-same-owner --no-same-permissions -xf "$root/linux-hermes-support.tar" -C "$root/support"
test -z "$(find "$root/support" -type l -print -quit)"
timeout 180s env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 python3 -I -B - <<'READER_FIXTURE_PYTHON_UNIT'
${hermesUnitPythonProgram(names)}
READER_FIXTURE_PYTHON_UNIT`,200000));
    process.stderr.write(JSON.stringify({...linuxFixtureDiagnostic('hermes_python_unit_result',names,options.expectedBuildId),result:pythonTests})+'\n');
    check(pythonTests.group==='hermes-python-unit'&&pythonTests.platform==='posix'&&pythonTests.tests>=24&&pythonTests.passed===pythonTests.tests&&pythonTests.failures===0&&pythonTests.errors===0&&pythonTests.skipped===0&&pythonTests.posixTokenPermissionsPassed&&pythonTests.successful,'hermes_python_unit_and_posix_permissions');phase('hermes_python_unit_posix_permissions');
    const pgPassword=randomBytes(32).toString('hex'),bootstrap=randomBytes(32).toString('hex'),ownerPassword=randomBytes(24).toString('hex');
    const webEnvironment={NODE_ENV:'production',NEXT_TELEMETRY_DISABLED:'1',NODE_OPTIONS:'--max-old-space-size=320',DATABASE_URL:'postgresql://reader_linux_fixture:'+pgPassword+'@'+names.pg+':5432/reader_linux_fixture',APP_URL:'http://127.0.0.1:'+options.port,PORT:'3000',HOSTNAME:'0.0.0.0',TZ:'Asia/Shanghai',WB_MASTER_KEY:randomBytes(32).toString('hex'),WB_SETUP_TOKEN:bootstrap,ADMIN_TOKEN:randomBytes(32).toString('hex'),WB_MEDIA_DIR:'/app/var/media'};
    const environmentText=Object.entries(webEnvironment).map(([key,value])=>key+'='+value).join('\n'),restartedText=Object.entries(webEnvironment).filter(([key])=>key!=='WB_SETUP_TOKEN').map(([key,value])=>key+'='+value).join('\n');
    await ssh(`${remoteGuard(names)}
umask 077
cat > "$root/pg.env" <<'READER_FIXTURE_PG_ENV'
POSTGRES_DB=reader_linux_fixture
POSTGRES_USER=reader_linux_fixture
POSTGRES_PASSWORD=${pgPassword}
READER_FIXTURE_PG_ENV
cat > "$root/web.env" <<'READER_FIXTURE_WEB_ENV'
${environmentText}
READER_FIXTURE_WEB_ENV
cat > "$root/web-restarted.env" <<'READER_FIXTURE_RESTARTED_ENV'
${restartedText}
READER_FIXTURE_RESTARTED_ENV`);
    const installOutput=await ssh(`${remoteGuard(names)}
timeout 600s docker run --pull=never --rm --name ${quote(names.install)} ${labelArgument(names)} --network ${quote(names.egress)} ${containerLimit(.75,512)} --read-only --tmpfs=/tmp:rw,nosuid,size=33554432 --mount ${quote('type=bind,source='+names.root+'/runtime,target=/app')} --mount ${quote('type=bind,source='+names.root+'/cache,target=/npm-cache')} --mount ${quote('type=volume,source='+names.mediaVolume+',target=/fixture-media')} --env HOME=/tmp --env npm_config_userconfig=/dev/null --env npm_config_cache=/npm-cache --env NODE_OPTIONS=--max-old-space-size=256 --workdir /app ${nodeImage} sh -c ${quote('npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null 2>&1 && mkdir -p /app/var/media && chown 1000:1000 /fixture-media && node -e \'require("sharp")({create:{width:1,height:1,channels:3,background:"#002fa7"}}).png().toBuffer().then(()=>console.log(JSON.stringify({platform:process.platform,arch:process.arch,node:process.version,sharpNative:true}))).catch(()=>process.exit(1))\'')}
docker network rm ${quote(names.egress)} >/dev/null`,630000);
    const installed=JSON.parse(installOutput);check(installed.platform==='linux'&&installed.sharpNative===true,'linux_native_runtime_dependencies');phase('bounded_serial_linux_npm_and_native_sharp');
    await ssh(`${remoteGuard(names)}
${pgStart(names)}
docker run --pull=never --rm --name ${quote(names.migrate)} ${labelArgument(names)} --network ${quote(names.network)} ${containerLimit(.65,512)} --user 1000:1000 --read-only --tmpfs=/tmp:rw,nosuid,size=33554432 --env-file "$root/web.env" --mount ${quote('type=bind,source='+names.root+'/runtime,target=/app,readonly')} --workdir /app ${nodeImage} node scripts/migrate-deployment.mjs >/dev/null
${webStart(names,options.port,false)}`,240000);phase('linux_pg16_packaged_migrations_and_production_web');
    const resourceRows=(await ssh(`${remoteGuard(names)}\ntest "$(docker network inspect --format '{{.Internal}}' ${quote(names.network)})" = false\n${resourceProof(names)}`)).split('\n').map(line=>JSON.parse(line));
    check(resourceRows.length===2&&resourceRows[0].Memory===512*1024*1024&&resourceRows[1].Memory===256*1024*1024&&resourceRows[0].NanoCpus===650000000&&resourceRows[1].NanoCpus===350000000,'actual_docker_resource_limits');
    check(resourceRows.every(row=>row.NetworkMode===names.network&&row.MemorySwap===row.Memory&&row.ReadonlyRootfs!==undefined),'actual_fixture_network_and_swap_limits');
    check(resourceRows[0].ReadonlyRootfs===true,'actual_readonly_application_root');
    check(resourceRows[0].PortBindings?.['3000/tcp']?.length===1&&resourceRows[0].PortBindings['3000/tcp'][0].HostIp==='127.0.0.1'&&resourceRows[0].PortBindings['3000/tcp'][0].HostPort===String(options.port),'actual_loopback_port_binding');
    check(resourceRows[0].ActualPorts?.['3000/tcp']?.length===1&&resourceRows[0].ActualPorts['3000/tcp'][0].HostIp==='127.0.0.1'&&resourceRows[0].ActualPorts['3000/tcp'][0].HostPort===String(options.port),'actually_published_loopback_port');
    const hostHttp=JSON.parse(await ssh(`timeout 10s env -i PATH=/usr/local/bin:/usr/bin:/bin python3 -I -B - <<'READER_FIXTURE_HOST_HEALTH'
import http.client,json
connection=http.client.HTTPConnection('127.0.0.1',${options.port},timeout=5); connection.request('GET','/api/health'); response=connection.getresponse(); data=json.loads(response.read(4096)); connection.close(); print(json.dumps({'status':response.status,'ok':data.get('ok') is True}))
READER_FIXTURE_HOST_HEALTH`));check(hostHttp.status===200&&hostHttp.ok,'remote_host_loopback_http_ready');phase('actual_private_bridge_host_loopback_http_ready');
    const localPort=await unusedLocalPort();tunnel=spawn('ssh',['-v','-N','-o','BatchMode=yes','-o','ConnectTimeout=10','-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-L','127.0.0.1:'+localPort+':127.0.0.1:'+options.port,sshHost],{env:cleanEnvironment(),windowsHide:true,stdio:['ignore','pipe','pipe']});
    let tunnelError=false,tunnelDetails='';tunnel.on('error',()=>{tunnelError=true;});tunnel.stdout.on('data',()=>{});tunnel.stderr.on('data',bytes=>{if(tunnelDetails.length<100000)tunnelDetails+=bytes;});
    const clientOptions={origin:'http://127.0.0.1:'+localPort,originHeader:webEnvironment.APP_URL,fixtureId:names.id,bootstrap,ownerPassword};let tunnelReady=false;
    for(let i=0;i<100;i++){check(!tunnelError&&tunnel.exitCode===null,'live_fixture_ssh_tunnel');const ready=await linuxFixtureHealthProbe(clientOptions.origin);if(ready.ok){tunnelReady=true;break;}await new Promise(resolve=>setTimeout(resolve,250));}
    const sshTransport={probe:'node:http',ready:tunnelReady,listeningSeen:/Local forwarding listening/i.test(tunnelDetails),authenticatedSeen:/Authenticated to /i.test(tunnelDetails),administrativelyProhibited:/administratively prohibited/i.test(tunnelDetails),remoteConnectionRefused:/Connection refused/i.test(tunnelDetails)};
    process.stderr.write(JSON.stringify({...linuxFixtureDiagnostic('fixture_tunnel_probe',names,options.expectedBuildId),transport:sshTransport})+'\n');check(tunnelReady,'fixture_ssh_tunnel_ready');
    const first=await firstLinuxSmokePhase(clientOptions);phases.push(...first.phases);phase('linux_first_http_and_sdk_mcp_checks');
    let symlinkRejected;
    try{
      await ssh(assetSymlinkScript(names,first.state.assetStorageKey,first.state.imageHash,'link'));
      symlinkRejected=await verifyLinuxSymlinkResponse(clientOptions,first.state);
    }finally{await ssh(assetSymlinkScript(names,first.state.assetStorageKey,first.state.imageHash,'restore'));}
    const restored=await verifyLinuxOriginalRestored(clientOptions,first.state),linuxSymlink={...symlinkRejected,...restored,fixtureMediaVolumeOnly:true,windowsSuiteSkipUnchanged:true};phase('linux_media_symlink_rejected_and_original_restored');
    await ssh(writeHermesFixtureCredentialsScript(names,options.port,first.state.agent.token));
    const bridgeOutput=JSON.parse(await ssh(`${remoteGuard(names)}
timeout 180s env -i PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 python3 -I -B - <<'READER_FIXTURE_HERMES_REPORTS'
${hermesReportsPythonProgram(names)}
READER_FIXTURE_HERMES_REPORTS`,200000));
    const hermesBridge=await verifyLinuxHermesReports(clientOptions,first.state,bridgeOutput);phase('one_fixture_agent_three_hermes_roles_idempotent');
    await ssh(`${remoteGuard(names)}
${fixtureContainerGuard(names,names.web)}
${fixtureContainerGuard(names,names.pg)}
docker container rm -f ${quote(names.web)} ${quote(names.pg)} >/dev/null
${pgStart(names)}
${webStart(names,options.port,true)}`,180000);phase('recreated_only_fixture_containers_without_bootstrap');
    const second=await restartedLinuxSmokePhase(clientOptions,first.state);phases.push(...second.phases);phase('linux_persistent_restart_and_identity_checks');
    report={fixtureOnly:true,productionDataUsed:false,platformWrites:0,linuxContainerVerified:true,formalDockerImageVerified:false,productionDomainSwitched:false,buildId:prepared.buildId,buildDirectory:prepared.buildDirectory,archiveSha256:prepared.archiveSha256,packageLockSha256:prepared.packageLockSha256,artifactFiles:prepared.fileCount,support:{archiveSha256:prepared.support.archiveSha256,files:prepared.support.files},pythonTests,linuxSymlink,hermesBridge,sshTransport,hostLoopbackHttp:hostHttp,linuxRuntime:installed,baseImageIds:{web:resourceRows[0].ImageId,postgres:resourceRows[1].ImageId},resources:{webMemoryMiB:512,postgresMemoryMiB:256,totalMemoryMiB:768,totalCpu:1,loopbackOnly:true,networkInternal:false,privateBridgeIsolated:true},privateMediaSha256:second.privateMediaSha256,phases,cleanupSucceeded:false};
  }catch(error){
    const failure=new LinuxFixtureExecutionError('fixture_failed',names,options.expectedBuildId,phases.at(-1)||'not_started',[safeLinuxFailureCode(error)]);process.stderr.write(JSON.stringify(failure.diagnostic)+'\n');throw failure;
  }finally{
    const cleanupFailures=[];let boundaryFailure=false;
    try{await stopTunnel(tunnel);}catch{cleanupFailures.push('tunnel_stop');}
    try{if(remoteAttempted)await ssh(linuxCleanupScript(names),90000);}catch{cleanupFailures.push('remote_cleanup');}
    if(!cleanupFailures.length&&prepared)try{await assertLinuxLocalRoot(prepared.root);await rm(prepared.root,{recursive:true,force:false});}catch{cleanupFailures.push('local_cleanup');}
    if(productionBefore){
      try{
        const after=await observeProductionContainers(),unchanged=sameProductionContainers(productionBefore.containers,after.containers);boundaryFailure=!unchanged;
        if(report)report.productionContainers={before:productionBefore,after,unchanged};
        process.stderr.write(JSON.stringify({...linuxFixtureDiagnostic('production_boundary_after',names,options.expectedBuildId),unchanged,before:productionBefore,after})+'\n');
      }catch{boundaryFailure=true;diagnostic('production_boundary_failed',{failureCodes:['production_observation_failed']});}
    }
    if(cleanupFailures.length){
      const failure=new LinuxFixtureExecutionError('fixture_cleanup_failed',names,options.expectedBuildId,phases.at(-1)||'not_started',cleanupFailures);process.stderr.write(JSON.stringify(failure.diagnostic)+'\n');throw failure;
    }
    if(boundaryFailure){const failure=new LinuxFixtureExecutionError('production_boundary_failed',names,options.expectedBuildId,phases.at(-1)||'not_started',['production_identity_or_health_changed']);process.stderr.write(JSON.stringify(failure.diagnostic)+'\n');throw failure;}
    cleanupSucceeded=true;diagnostic('fixture_cleanup_succeeded',{ok:true});
  }
  check(cleanupSucceeded&&!!report,'complete_linux_fixture_cleanup');report.cleanupSucceeded=true;return report;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  (async()=>{const options=parseLinuxRuntimeOptions(process.argv.slice(2));if(options.mode==='plan')console.log(JSON.stringify(linuxRuntimePlan,null,2));else if(options.mode==='prepare')console.log(JSON.stringify({mode:'prepared-locally',remoteResourcesStarted:false,...await prepareLinuxRuntime(options)},null,2));else console.log(JSON.stringify(await executeLinuxRuntime(options),null,2));})().catch(error=>{if(error instanceof LinuxFixtureExecutionError)console.error(JSON.stringify({...error.diagnostic,phase:'cli_failure'}));else console.error('Linux runtime fixture options or preparation did not complete; child output and generated credentials withheld.');process.exitCode=1;});
}
