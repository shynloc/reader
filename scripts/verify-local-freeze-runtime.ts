/** Explicit fresh-fixture proof. Never opens the developer's source or reads deployment env. */
import assert from 'node:assert/strict';
import {spawn,type ChildProcess} from 'node:child_process';
import {createCipheriv,createHash,randomBytes,randomUUID,scryptSync} from 'node:crypto';
import {cp,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rm,symlink,unlink,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {statements} from '../src/lib/workbench/schema-sql.mjs';
import {captureSourceSnapshot,type SourceSnapshotDatabase,type SourceSnapshotFrame} from '../src/lib/workbench/source-snapshot';
import {verifyFinalSourcePackage,type FinalSourcePackageResult} from '../src/lib/workbench/final-source-package';
import {getVerifiedPrivateMigrationPacket,verifyPrivateMigrationPacket,type PrivateMigrationSourceSchema} from '../src/lib/workbench/private-migration-packet';

const LABEL='reader-local-freeze-runtime-fixture-v1',PREFIX='reader-local-freeze-runtime-',MARKER='.reader-local-freeze-runtime-fixture';
const MAX_ATTACHMENT=64*1024*1024;
export type LocalFreezeFixtureOptions={execute:boolean;fixtureOnly:boolean;browserFixture:boolean;port:number};
function fail(code:string):never{throw new Error(code);}
export function parseLocalFreezeFixtureOptions(args:readonly string[]):LocalFreezeFixtureOptions{
  let execute=false,fixtureOnly=false,browserFixture=false,port=4192;const seen=new Set<string>();
  for(const arg of args){const name=arg.split('=')[0];if(seen.has(name))fail('duplicate_fixture_option');seen.add(name);
    if(arg==='--execute')execute=true;else if(arg==='--fixture-only')fixtureOnly=true;else if(arg==='--browser-fixture')browserFixture=true;
    else if(/^--port=419[2-9]$/.test(arg))port=Number(arg.slice(7));else fail('unsupported_fixture_option');}
  if(execute&&!fixtureOnly)fail('fixture_only_required');return {execute,fixtureOnly,browserFixture,port};
}
export function localFreezeFixturePlan(options:LocalFreezeFixtureOptions){
  return {fixture:LABEL,mode:options.execute?(options.browserFixture?'browser-fixture':'execute'):'plan',browserFixture:options.browserFixture,port:options.port,freshOsTemporaryRoot:true,source:'new-synthetic-pglite',existingSourceOpened:false,externalServices:false,worker:false,
    stages:['trusted-fresh-schema','closed-fixture-seed','native-next-fresh-boot','owner-and-agent-auth','final-handoff-attachment','receipt-and-inner-archive-authentication','sealed-api-and-loader','close-proven-cold-copy','typed-database-and-media-equality','owned-process-and-root-cleanup']};
}
export function isWithinFixture(root:string,path:string){const part=relative(resolve(root),resolve(path));return !!part&&!isAbsolute(part)&&part!=='..'&&!part.startsWith('..'+sep);}
/** Source allowlist: no arbitrary root copy, deployment env, data volume, build cache or Git. */
export function allowsFixtureSource(relativeName:string){
  const parts=relativeName.replaceAll('\\','/').split('/');if(parts.some(part=>!part||part==='.'||part==='..'||part.toLowerCase().startsWith('.env')))return false;
  if(parts.length===1)return ['package.json','package-lock.json','tsconfig.json','next-env.d.ts','next.config.ts'].includes(parts[0]);
  return ['src','public'].includes(parts[0]);
}
export function localFreezeFixtureEnvironment(input:Readonly<Record<string,string|undefined>>,paths:{project:string;database:string;media:string;snapshots:string},port:number,masterKey:string):NodeJS.ProcessEnv{
  const result:NodeJS.ProcessEnv={NODE_ENV:'development'};
  for(const key of ['SystemRoot','SYSTEMROOT','WINDIR','COMSPEC','PATH','Path','PATHEXT','TEMP','TMP','TMPDIR','HOME','USERPROFILE','APPDATA','LOCALAPPDATA'])if(input[key])result[key]=input[key];
  return {...result,NODE_ENV:'development',NEXT_TELEMETRY_DISABLED:'1',WB_WORKER_DISABLED:'1',WB_LOCAL_FREEZE_TRACKING:'1',APP_URL:'http://localhost:'+port,
    LOCAL_PGLITE_PATH:paths.database,WB_MEDIA_DIR:paths.media,WB_SOURCE_SNAPSHOT_DIR:paths.snapshots,WB_MASTER_KEY:masterKey};
}
async function assertRoot(root:string){
  const physical=await realpath(root),temporary=await realpath(tmpdir()),stat=await lstat(root);
  if(!stat.isDirectory()||stat.isSymbolicLink()||!isWithinFixture(temporary,physical)||!basename(physical).startsWith(PREFIX)||(await readFile(join(physical,MARKER),'utf8'))!==LABEL+'\n')fail('unsafe_fixture_root');
  return physical;
}
export type LocalFreezeBrowserConfig={format:'reader-local-freeze-browser-fixture/1';entryUrl:string;sourceId:string;owner:{id:string;email:string;password:string};agent:{id:string;token:string};masterKey:string;paths:{project:string;database:string;media:string;snapshots:string}};
/** Fixed private output under this run's marker root; never serves or logs its contents. */
export async function writeLocalFreezeBrowserConfig(root:string,config:LocalFreezeBrowserConfig){
  const physical=await assertRoot(root);for(const path of Object.values(config.paths))if(!isWithinFixture(physical,path))fail('unsafe_fixture_config');
  const entry=new URL(config.entryUrl);if(entry.protocol!=='http:'||entry.hostname!=='localhost'||!/^419[2-9]$/.test(entry.port)||entry.username||entry.password||entry.pathname!=='/'||entry.search||entry.hash)fail('unsafe_fixture_config');
  const path=join(physical,'browser-fixture.json');await writeFile(path,JSON.stringify(config),{flag:'wx',mode:0o600});return path;
}
export async function removeLocalFreezeFixtureRoot(root:string){const physical=await assertRoot(root);const modules=join(physical,'project','node_modules');
  try{const stat=await lstat(modules);if(stat.isSymbolicLink())await unlink(modules);else{
    if(!stat.isDirectory())fail('unsafe_fixture_dependencies');const inventory=JSON.parse(await readFile(join(modules,'.reader-fixture-dependencies'),'utf8')) as {label?:unknown;links?:unknown};
    if(inventory.label!==LABEL||!Array.isArray(inventory.links)||inventory.links.length>5000||inventory.links.some(name=>typeof name!=='string'||name==='next'||!/^@?[a-z0-9][a-z0-9_.-]*$/i.test(name))||new Set(inventory.links).size!==inventory.links.length)fail('unsafe_fixture_dependencies');
    const links=new Set(inventory.links as string[]),names=await readdir(modules);if(names.some(name=>!links.has(name)&&name!=='next'&&name!=='.reader-fixture-dependencies'))fail('unsafe_fixture_dependencies');
    // Validate the whole owned dependency set before unlinking any junction.
    for(const name of names){const item=await lstat(join(modules,name));if(links.has(name)?!item.isSymbolicLink():name==='next'&&(!item.isDirectory()||item.isSymbolicLink()))fail('unsafe_fixture_dependencies');}
    for(const name of names)if(links.has(name))await unlink(join(modules,name));
  }}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  await rm(physical,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
async function copyTree(source:string,target:string,relativeName:string){
  const stat=await lstat(source);if(stat.isSymbolicLink())fail('fixture_source_symlink');
  if(stat.isDirectory()){await mkdir(target,{recursive:true});for(const name of await readdir(source)){const next=relativeName+'/'+name;if(allowsFixtureSource(next))await copyTree(join(source,name),join(target,name),next);}}
  else if(stat.isFile())await cp(source,target,{errorOnExist:true,force:false});else fail('fixture_source_not_file');
}
async function stageProject(repository:string,root:string){
  const project=join(root,'project');await mkdir(project);
  for(const name of ['package.json','package-lock.json','tsconfig.json','next-env.d.ts','next.config.ts','src','public']){
    try{await copyTree(join(repository,name),join(project,name),name);}catch(error){if(name!=='public'||(error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
  const modules=join(project,'node_modules'),original=await realpath(join(repository,'node_modules')),dependencyNames=(await readdir(original)).filter(name=>!name.startsWith('.'));await mkdir(modules);await writeFile(join(modules,'.reader-fixture-dependencies'),JSON.stringify({label:LABEL,links:dependencyNames.filter(name=>name!=='next')}),{flag:'wx'});
  // Next builds development entries with './'+relative(project,nextPackage). The
  // package must physically share the project's Windows drive; preserve-symlinks
  // instead duplicates compiled-webpack/plugin identities during CSS compilation.
  for(const name of dependencyNames){
    if(name==='next')await cp(join(original,name),join(modules,name),{recursive:true,errorOnExist:true,force:false,filter:async path=>{if((await lstat(path)).isSymbolicLink())fail('fixture_dependency_symlink');return !basename(path).toLowerCase().startsWith('.env');}});
    else await symlink(join(original,name),join(modules,name),process.platform==='win32'?'junction':'dir');
  }return project;
}
const sha=(value:Uint8Array|string)=>createHash('sha256').update(value).digest('hex');
const adapter=(db:PGlite):SourceSnapshotDatabase=>({transaction:callback=>db.transaction(tx=>callback({query:async(sql,parameters)=>({rows:(await tx.query(sql,parameters)).rows as Record<string,unknown>[]})}))});
async function baseDDL(repository:string){const match=(await readFile(join(repository,'scripts','migrate.mjs'),'utf8')).match(/const sql = `([\s\S]*?)`;/);if(!match||match[1].includes('${'))fail('untrusted_fixture_ddl');return match[1]+';\n'+statements.join(';\n')+';DELETE FROM topics;';}
async function snapshot(db:PGlite){let schema:PrivateMigrationSourceSchema|undefined;const frames:SourceSnapshotFrame[]=[];const manifest=await captureSourceSnapshot({database:adapter(db),sink:{async write(frame){frames.push(frame);if(frame.type==='database-schema')schema=frame;},async complete(){},async abort(){}}});assert.ok(schema);return {schema,manifest,frames};}
async function trustedSchema(ddl:string){const db=new PGlite();try{await db.waitReady;await db.exec(ddl);return (await snapshot(db)).schema;}finally{await db.close();}}
function encryptedSecret(master:string,value:string){const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',createHash('sha256').update(master).digest(),iv),bytes=Buffer.concat([cipher.update(JSON.stringify({apiKey:value}),'utf8'),cipher.final()]);return ['v1',iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),bytes.toString('base64url')].join('.');}
async function seed(database:string,media:string,ddl:string,master:string){
  const ownerId=randomUUID(),agentId=randomUUID(),password=randomBytes(32).toString('base64url'),agentToken='rwb_'+randomBytes(32).toString('base64url'),secret=randomBytes(32).toString('base64url'),salt=randomBytes(16).toString('hex');
  const passwordHash='scrypt:16384:8:1:'+salt+':'+scryptSync(password,salt,32,{N:16384,r:8,p:1,maxmem:64*1024*1024}).toString('hex');
  const scopes=['articles','sources','topics','projects','variants','accounts','metrics','tasks'].flatMap(kind=>[kind+':read',kind+':write']);
  const assetId='asset-'+randomUUID(),storageKey=randomUUID()+'.png',at='2026-10-01T01:02:03.123456Z';
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7V0AAAAASUVORK5CYII=','base64');
  await mkdir(media,{recursive:true,mode:0o700});await writeFile(join(media,storageKey),png,{flag:'wx',mode:0o600});
  const db=new PGlite(database);try{await db.waitReady;await db.exec(ddl);
    await db.query('INSERT INTO wb_users(id,email,name,password_hash,created_at) VALUES($1,$2,$3,$4,$5)',[ownerId,'freeze-fixture@example.invalid','Synthetic Freeze Owner',passwordHash,at]);
    await db.query('INSERT INTO wb_agents(id,name,token_hash,scopes,created_at) VALUES($1,$2,$3,$4::jsonb,$5)',[agentId,'Synthetic 16 Scope Agent',sha(agentToken),JSON.stringify(scopes),at]);
    await db.query("INSERT INTO topics(id,name,slug) VALUES(41,'Synthetic freeze topic','freeze-fixture')");
    await db.query("INSERT INTO digests(id,topic_id,digest_date,headline) VALUES(72,41,'2026-10-01','Synthetic edition')");
    await db.query("INSERT INTO digest_items(id,digest_id,title,source_url,published_at) VALUES(93,72,'Synthetic public article','https://example.invalid/freeze-fixture',$1)",[at]);
    await db.query("INSERT INTO generation_runs(status,digest_date,message) VALUES('success','2026-10-01','Synthetic run')");
    await db.query("INSERT INTO page_views(id,session_id,path,created_at) VALUES(9007199254740993,'synthetic','/daily',$1)",[at]);
    await db.query("INSERT INTO page_dwells(session_id,path,duration_ms,created_at) VALUES('synthetic','/daily',123,$1)",[at]);
    const records=[['fixture-article','articles','{"title":"Synthetic private article","readerItemId":93,"large":900719925474099312345}'],['fixture-project','projects','{"title":"Synthetic project","body":"Fixture draft version two","large":900719925474099312345}'],['fixture-model','models','{"name":"Disabled fixture model","enabled":false}'],[assetId,'assets',JSON.stringify({name:'fixture.png',filename:'fixture.png',mime:'image/png',size:png.length,sha256:sha(png),storageKey,url:'/api/workbench/assets/'+assetId,status:'ready'})]];
    for(const [id,kind,data]of records)await db.query('INSERT INTO wb_records(id,kind,data,revision,created_at,updated_at) VALUES($1,$2,$3::jsonb,2,$4,$4)',[id,kind,data,at]);
    await db.query('INSERT INTO wb_records(id,kind,data,created_at,updated_at,deleted_at) VALUES($1,$2,$3::jsonb,$4,$4,$4)',['fixture-archived','projects','{"body":"Archived synthetic evidence","large":900719925474099312345}',at]);
    for(const revision of [1,2])await db.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id,created_at) VALUES($1,$2,$3::jsonb,$4,$5)',['fixture-project',revision,'{"body":"Fixture history '+revision+'","large":900719925474099312345}',ownerId,at]);
    await db.query('INSERT INTO wb_record_secrets(record_id,encrypted,names,updated_at) VALUES($1,$2,$3::jsonb,$4)',['fixture-model',encryptedSecret(master,secret),'["apiKey"]',at]);
    await db.query('INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint,result,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6)',[agentId,'fixture.operation','fixture-key',sha('fixture-key'),'{"id":"fixture-project","large":900719925474099312345}',at]);
    await db.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,details,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7)',[randomUUID(),agentId,'agent','Synthetic 16 Scope Agent','fixture.seed','{"historical":true,"large":900719925474099312345}',at]);
    await db.query('INSERT INTO wb_article_ingest_keys(key,kind,article_id,details,created_at) VALUES($1,$2,$3,$4::jsonb,$5)',['fixture-ingest','identity','fixture-article','{"large":900719925474099312345}',at]);
  }finally{await db.close();}
  return {ownerId,agentId,password,agentToken,secret,assetId,storageKey,png,scopes};
}
async function portFree(port:number){await new Promise<void>((yes,no)=>{const server=createServer();server.once('error',()=>no(new Error('fixture_port_busy')));server.listen(port,'127.0.0.1',()=>server.close(error=>error?no(error):yes()));});}
async function stopOwned(child:ChildProcess){if(child.exitCode!==null||child.signalCode!==null)return;const done=new Promise<void>(yes=>child.once('exit',()=>yes()));child.kill('SIGTERM');let timer:ReturnType<typeof setTimeout>|undefined;
  const exited=await Promise.race([done.then(()=>true),new Promise<false>(yes=>{timer=setTimeout(()=>yes(false),12_000);})]);if(timer)clearTimeout(timer);if(!exited&&child.exitCode===null&&child.signalCode===null){if(process.platform==='win32')await new Promise<void>((yes,no)=>{const killer=spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true});killer.once('error',no);killer.once('exit',code=>code===0?yes():no(new Error('fixture_process_stop_failed')));});else child.kill('SIGKILL');await done;}}
async function responseBytes(response:Response){const reader=response.body?.getReader();assert.ok(reader);const parts:Uint8Array[]=[];let size=0;try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>MAX_ATTACHMENT){await reader.cancel();fail('fixture_attachment_limit');}parts.push(part.value);}return Buffer.concat(parts);}finally{reader.releaseLock();}}
async function* bytes(value:Uint8Array){for(let offset=0;offset<value.length;offset+=32768)yield value.subarray(offset,offset+32768);}
async function copyClosedDatabase(root:string,source:string,destination:string){await assertRoot(root);if(!isWithinFixture(root,source)||!isWithinFixture(root,destination))fail('unsafe_fixture_copy');
  await cp(source,destination,{recursive:true,errorOnExist:true,force:false,filter:async path=>{if((await lstat(path)).isSymbolicLink())fail('fixture_database_symlink');return true;}});}

export async function runLocalFreezeFixture(options:LocalFreezeFixtureOptions,repository=resolve(process.cwd())){
  if(!options.execute||!options.fixtureOnly)fail('fixture_execution_not_authorized');await portFree(options.port);
  const root=await mkdtemp(join(await realpath(tmpdir()),PREFIX));await writeFile(join(root,MARKER),LABEL+'\n',{flag:'wx',mode:0o600});
  const browserStop=new AbortController(),onStop=()=>browserStop.abort();if(options.browserFixture){process.once('SIGINT',onStop);process.once('SIGTERM',onStop);}
  let child:ChildProcess|undefined,stage='prepare',closedCopy:PGlite|undefined,diagnostics='',firstDiagnostics='',networkAttempts=0,blockedFrameworkVersionChecks=0;const checked:string[]=[];
  const note=(value:string)=>{if(browserStop.signal.aborted)fail('fixture_browser_stopped');stage=value;process.stdout.write(JSON.stringify({fixture:LABEL,stage})+'\n');};
  try{await assertRoot(root);const project=await stageProject(repository,root),database=join(project,'var','database'),media=join(project,'var','media'),snapshots=join(root,'snapshots');await mkdir(dirname(database),{recursive:true});
    const master=randomBytes(48).toString('base64url'),ddl=await baseDDL(repository);note('trusted-fresh-schema');const trusted=await trustedSchema(ddl);note('closed-fixture-seed');const fixture=await seed(database,media,ddl,master);checked.push('source-seed-close-awaited');
    const canonical=await realpath(database),expectedSourceId=sha('reader-workbench:local-pglite-source:v1\0'+(process.platform==='win32'?canonical.toLowerCase():canonical));
    const launch=join(project,'fixture-native-next.cjs');await writeFile(launch,`'use strict';
const http=require('node:http'),https=require('node:https');
function allowed(value){try{const u=new URL(typeof value==='string'||value instanceof URL?value:(value.href||('http://'+(value.hostname||value.host||'')+':'+(value.port||80))));return ['127.0.0.1','localhost'].includes(u.hostname)&&u.port===process.env.FIXTURE_PORT;}catch{return false;}}
function denied(value){const versionCheck=String(value)==='https://registry.npmjs.org/-/package/next/dist-tags';process.send?.({type:'fixture-network-denied',frameworkVersionCheck:versionCheck});throw new Error(versionCheck?'fixture_framework_version_check_blocked':'fixture_external_network_denied');}
for(const mod of [http,https])for(const key of ['request','get']){const original=mod[key];mod[key]=function(value,...args){if(!allowed(value))return denied(value);return original.call(this,value,...args);};}
const originalFetch=global.fetch;global.fetch=function(value,...args){const url=typeof value==='string'||value instanceof URL?value:value.url;if(!allowed(url))return denied(url);return originalFetch.call(this,value,...args);};
require('next/dist/server/lib/start-server').startServer({dir:process.cwd(),port:Number(process.env.FIXTURE_PORT),hostname:'127.0.0.1',isDev:true,allowRetry:false}).catch(()=>{process.send?.({type:'fixture-server-failed'});process.exit(1);});
`,{flag:'wx'});
    note('native-next-fresh-boot');const env=localFreezeFixtureEnvironment(process.env,{project,database,media,snapshots},options.port,master);env.FIXTURE_PORT=String(options.port);
    child=spawn(process.execPath,[launch],{cwd:project,env,stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});child.on('message',value=>{if(value&&typeof value==='object'&&(value as {type?:string}).type==='fixture-network-denied'){if((value as {frameworkVersionCheck?:boolean}).frameworkVersionCheck)blockedFrameworkVersionChecks++;else networkAttempts++;}});
    // Keep diagnostics private and bounded; never print raw server errors, rows or credentials.
    for(const stream of [child.stdout,child.stderr])stream?.on('data',value=>{if(firstDiagnostics.length<32_000)firstDiagnostics=(firstDiagnostics+String(value)).slice(0,32_000);diagnostics=(diagnostics+String(value)).slice(-48_000);});
    const base='http://localhost:'+options.port,request=async(path:string,init:RequestInit={})=>fetch(base+path,{...init,redirect:'manual',signal:AbortSignal.any([browserStop.signal,AbortSignal.timeout(180_000)])});
    const until=Date.now()+180_000;let fatalResponses=0;for(;;){if(browserStop.signal.aborted)fail('fixture_browser_stopped');if(child.exitCode!==null)fail('fixture_next_start_failed');try{const ready=await request('/api/health');await ready.arrayBuffer();if(ready.status===200)break;if(ready.status===500)fatalResponses++;}catch{}if(fatalResponses>=2)fail('fixture_next_request_failed');if(Date.now()>until)fail('fixture_next_not_ready');await new Promise(yes=>setTimeout(yes,500));}
    if(options.browserFixture){
      note('browser-fixture-ready');const configPath=await writeLocalFreezeBrowserConfig(root,{format:'reader-local-freeze-browser-fixture/1',entryUrl:base,sourceId:expectedSourceId,owner:{id:fixture.ownerId,email:'freeze-fixture@example.invalid',password:fixture.password},agent:{id:fixture.agentId,token:fixture.agentToken},masterKey:master,paths:{project,database,media,snapshots}});
      process.stdout.write(JSON.stringify({fixture:LABEL,mode:'browser-fixture',entryUrl:base,fixtureConfig:configPath,stop:'Ctrl+C in this terminal',automaticFreeze:false})+'\n');
      await new Promise<void>((yes,no)=>{const stopped=()=>{child?.removeListener('exit',exited);yes();},exited=()=>{browserStop.signal.removeEventListener('abort',stopped);no(new Error('fixture_browser_server_exited'));};browserStop.signal.addEventListener('abort',stopped,{once:true});child!.once('exit',exited);if(browserStop.signal.aborted)stopped();});
      await stopOwned(child);child=undefined;await portFree(options.port);await removeLocalFreezeFixtureRoot(root);return {fixture:LABEL,mode:'browser-fixture',processStopped:true,rootRemoved:true};
    }
    note('owner-and-agent-auth');const login=await request('/api/workbench/auth/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:base},body:JSON.stringify({email:'freeze-fixture@example.invalid',password:fixture.password})});assert.equal(login.status,200);await login.arrayBuffer();const cookie=login.headers.get('set-cookie')?.split(';')[0];assert.ok(cookie);
    const headers={Cookie:cookie,Origin:base};const agent=await request('/api/workbench/records/articles',{headers:{Authorization:'Bearer '+fixture.agentToken}});assert.equal(agent.status,200);const articleBody=await agent.json();assert.ok(JSON.stringify(articleBody).includes('Synthetic private article'));checked.push('real-owner-login','real-agent-auth-update');
    const anonymous=await request('/api/workbench/freeze');assert.equal(anonymous.status,401);await anonymous.arrayBuffer();const nonOwner=await request('/api/workbench/freeze',{headers:{Authorization:'Bearer '+fixture.agentToken}});assert.equal(nonOwner.status,403);await nonOwner.arrayBuffer();
    const statusResponse=await request('/api/workbench/freeze',{headers});assert.equal(statusResponse.status,200);const status=await statusResponse.json();assert.equal(status.canFreeze,true);assert.equal(status.phase,'open');assert.equal(status.source.sourceId,expectedSourceId);checked.push('fresh-instrumentation-adoption','physical-source-identity');
    note('final-handoff-attachment');const response=await request('/api/workbench/freeze',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({action:'freeze',...status.source})});
    if(response.status!==200){const error=await response.json().catch(()=>null);process.stdout.write(JSON.stringify({fixture:LABEL,stage,httpStatus:response.status,code:typeof error?.code==='string'&&/^[a-z_]+$/.test(error.code)?error.code:'unknown'})+'\n');fail('fixture_handoff_rejected');}
    assert.match(response.headers.get('content-disposition')||'',/^attachment;/);const attachment=await responseBytes(response);assert.equal(attachment.subarray(0,8).toString(),'RWBFP01\n');for(const secret of [master,fixture.password,fixture.agentToken,fixture.secret])assert.equal(attachment.includes(Buffer.from(secret)),false);
    note('receipt-and-inner-archive-authentication');let outer:FinalSourcePackageResult|undefined;const inner:Uint8Array[]=[];await verifyFinalSourcePackage({source:bytes(attachment),masterKey:master,expectedSourceId,sink:{async write(chunk){inner.push(Buffer.from(chunk));},async complete(result){outer=result;},async abort(){inner.length=0;}}});assert.ok(outer);assert.equal(outer.receiptVerified,true);assert.deepEqual(outer.receipt.counts,{operations:0,database:0,worker:0,media:0});assert.deepEqual({sourceId:outer.receipt.sourceId,bootId:outer.receipt.bootId,instanceId:outer.receipt.instanceId},status.source);
    const verified=await verifyPrivateMigrationPacket({source:bytes(Buffer.concat(inner)),masterKey:master,trustedSourceSchemas:[trusted]});const packet=getVerifiedPrivateMigrationPacket(verified);assert.equal(packet.database.dataSha256,outer.receipt.snapshot.databaseSha256);assert.equal(packet.database.schemaSha256,outer.receipt.snapshot.schemaSha256);assert.equal(packet.context.ownerId,fixture.ownerId);assert.equal(packet.media.files.length,1);assert.equal(packet.media.files[0].sha256,sha(fixture.png));assert.deepEqual(packet.media.files[0].assetIds,[fixture.assetId]);checked.push('outer-master-mac','authenticated-complete-inner-packet','drained-zero-counts','original-image-authentication');
    const table=(name:string)=>{const value=packet.tables.find(table=>table.name===name);assert.ok(value);return value;};const value=(name:string,column:string)=>{const entry=table(name);return entry.rows.map(row=>row[entry.columns.findIndex(c=>c.name===column)]);};
    assert.ok(value('wb_record_versions','data').every(cell=>cell?.includes('900719925474099312345')));assert.ok(value('wb_records','deleted_at').some(cell=>cell!==null));assert.ok(value('digest_items','published_at').some(cell=>cell?.includes('.123456')));assert.ok(value('page_views','id').includes('9007199254740993'));assert.deepEqual(JSON.parse(value('wb_agents','scopes')[0]!),fixture.scopes);assert.ok(value('wb_agents','last_used_at')[0]);assert.equal(table('wb_sessions').rows.length,1);checked.push('typed-bigint-json-and-microseconds','archive-history-identity-secret-idempotency');
    note('sealed-api-and-loader');for(const [path,init]of [['/api/health',{}],['/api/workbench/auth/status',{headers}],['/api/workbench/records/articles',{headers:{Authorization:'Bearer '+fixture.agentToken}}],['/api/analytics',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:'{}'}],['/api/mcp',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:'{}'}],['/api/workbench/assets/'+fixture.assetId,{headers}]] as [string,RequestInit][]){const sealed=await request(path,init);assert.equal(sealed.status,503,path);await sealed.arrayBuffer();}
    for(const path of ['/daily','/history','/status']){const page=await request(path);assert.equal(page.status,200,path);assert.match(await page.text(),/数据源维护中/);}checked.push('api-admission-503','ssr-loader-maintenance-view');
    note('close-proven-cold-copy');assert.ok(Date.parse(outer.receipt.closedAt)>=Date.parse(outer.receipt.drainedAt));const coldPath=join(root,'cold-copy');await copyClosedDatabase(root,database,coldPath);closedCopy=new PGlite(coldPath);await closedCopy.waitReady;const cold=await snapshot(closedCopy);assert.equal(cold.manifest.schemaSha256,packet.database.schemaSha256);assert.equal(cold.manifest.dataSha256,packet.database.dataSha256);assert.deepEqual(cold.manifest.tables,packet.database.tables);assert.deepEqual(cold.manifest.sequences,packet.database.sequences);assert.equal(sha(await readFile(join(media,fixture.storageKey))),packet.media.files[0].sha256);await closedCopy.close();closedCopy=undefined;checked.push('same-instance-close-receipt-before-copy','cold-copy-complete-typed-row-hash','all-six-sequences-unchanged');
    assert.equal(networkAttempts,0);assert.equal(diagnostics.includes('fixture_external_network_denied'),false);const result={fixture:LABEL,ok:true,checks:checked,tableCount:verified.tableCount,rowCount:verified.rowCount,mediaFiles:verified.mediaFiles,sourceDatabaseHash:verified.databaseSha256,sourceSchemaHash:verified.schemaSha256,otherExternalNetworkAttempts:networkAttempts,blockedFrameworkVersionChecks,externalNetworkAllowed:0,workerStarted:false,actualNext:true,coldCopyVerified:true};
    note('owned-process-and-root-cleanup');await stopOwned(child);child=undefined;await portFree(options.port);await removeLocalFreezeFixtureRoot(root);return {...result,processStopped:true,rootRemoved:true};
  }catch(error){
    if(options.browserFixture&&browserStop.signal.aborted)return {fixture:LABEL,mode:'browser-fixture',interrupted:true,processStopped:true,rootRemoved:true};
    // This fixture contains generated values only, but server diagnostics are still redacted.
    const matches=(firstDiagnostics+'\n'+diagnostics).split(/[\r\n]+/).filter(line=>/Error|Module not found|Can't resolve|Failed|⨯/.test(line)).slice(0,12).map(line=>line.slice(0,350).replace(/[A-Za-z]:[\\/][^\s)]+/g,'[fixture-path]').replace(/[A-Za-z0-9_-]{32,}/g,'[redacted]'));
    const missingFiles=[...new Set([...diagnostics.matchAll(/ENOENT:[^\r\n]*?open '([^']+)'/g)].map(match=>basename(match[1])))];
    const resolveRequests=[...new Set([...firstDiagnostics.matchAll(/Can't resolve '([^']+)'/g)].map(match=>match[1].replaceAll('\\','/').split('/').slice(-5).join('/')))];
    const assertion=error&&typeof error==='object'&&'actual' in error&&'expected' in error?{actual:typeof error.actual==='number'?error.actual:typeof error.actual,expected:typeof error.expected==='number'?error.expected:typeof error.expected}:undefined;
    process.stdout.write(JSON.stringify({fixture:LABEL,stage,diagnostics:matches,missingFiles,resolveRequests,errorClass:error instanceof Error?error.name:'unknown',assertion})+'\n');
    throw new Error('local_freeze_fixture_failed:'+stage);
  }finally{if(options.browserFixture){process.removeListener('SIGINT',onStop);process.removeListener('SIGTERM',onStop);}if(closedCopy)await closedCopy.close().catch(()=>{});if(child)await stopOwned(child);try{await assertRoot(root);await removeLocalFreezeFixtureRoot(root);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
}

if(process.argv[1]&&basename(process.argv[1])==='verify-local-freeze-runtime.ts'){
  void(async()=>{const options=parseLocalFreezeFixtureOptions(process.argv.slice(2));if(!options.execute){console.log(JSON.stringify(localFreezeFixturePlan(options)));return;}console.log(JSON.stringify(await runLocalFreezeFixture(options)));})().catch(error=>{const code=error instanceof Error&&/^(?:local_freeze_fixture_failed:[a-z-]+|[a-z_]+)$/.test(error.message)?error.message:'fixture_failed';console.error(JSON.stringify({fixture:LABEL,error:code}));process.exitCode=1;});
}
