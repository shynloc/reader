/** Runs the built standalone server against a new loopback-only PG16 fixture. */
import {spawn,execFile as execFileCallback} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomBytes} from 'node:crypto';
import {cp,lstat,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createServer} from 'node:net';
import pg from 'pg';
import sharp from 'sharp';
import {unzipSync,strFromU8} from 'fflate';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const repository=resolve(dirname(fileURLToPath(import.meta.url)),'..'),executeFile=promisify(execFileCallback);
const prefix='reader-runtime-fixture-',marker='.reader-runtime-fixture';
export const runtimePlan={mode:'plan-only',fixtureOnly:true,productionDataUsed:false,platformWrites:0,
  steps:['Copy the built standalone server and its Docker runtime support files into a marked temporary root','Start a new PostgreSQL 16 cluster on loopback with generated fixture-only credentials','Run the deployment migrations, then start the actual NODE_ENV=production HTTP server','Verify production Owner setup gate, REST/MCP shared records, revisions, private media, secrets, public boundaries and real worker heartbeat','Restart the same server without bootstrap token; verify persisted sessions/content/media and Owner login','Revoke the fixture Agent, stop both child processes and remove only the marked temporary tree'],
  notProven:['Linux container startup, production rollout or real external platform/model operations']};
export function parseRuntimeOptions(args){
  const options={execute:false,pgBin:'',buildDir:'.next-verification'};
  for(const arg of args){if(arg==='--execute')options.execute=true;else if(arg==='--plan'){}else if(arg.startsWith('--pg-bin='))options.pgBin=arg.slice(9);else if(arg.startsWith('--build-dir='))options.buildDir=arg.slice(12);else throw new Error('Only --plan, --execute, --pg-bin=<absolute PG16 bin> and --build-dir=.next[-verification] are accepted.');}
  if(!['.next','.next-verification'].includes(options.buildDir))throw new Error('Only this repository\'s known build directories are accepted.');
  if(options.execute&&(!options.pgBin||!isAbsolute(options.pgBin)))throw new Error('Explicit execution requires an absolute PG16 binary directory.');
  return options;
}
export async function assertRuntimeFixtureRoot(root){
  const actual=await realpath(root),temporary=await realpath(tmpdir());
  if(dirname(actual).toLowerCase()!==temporary.toLowerCase()||!basename(actual).startsWith(prefix))throw new Error('Runtime fixture root is outside the permitted temporary directory.');
  const info=await lstat(join(actual,marker));
  if(!info.isFile()||info.isSymbolicLink()||(await readFile(join(actual,marker),'utf8'))!=='reader-runtime-fixture-v1\n')throw new Error('Runtime fixture marker is missing or invalid.');
  return actual;
}
const check=(condition,code)=>{if(!condition)throw new Error('Runtime fixture assertion failed: '+code);};
async function unusedPort(){const server=createServer();await new Promise((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});const port=server.address().port;await new Promise((yes,no)=>server.close(error=>error?no(error):yes()));return port;}
async function command(file,args,env,cwd=repository,timeout=60000){try{return (await executeFile(file,args,{cwd,env,timeout,maxBuffer:2_000_000,windowsHide:true})).stdout.trim();}catch{throw new Error('Isolated runtime command failed: '+basename(file)+'; child output withheld.');}}
async function database(url,operation){const connection=new pg.Client({connectionString:url,connectionTimeoutMillis:5000});await connection.connect();try{return await operation(connection);}finally{await connection.end();}}
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function stopServer(child){
  if(!child||child.exitCode!==null||child.signalCode)return;
  child.kill('SIGTERM');
  for(let i=0;i<50&&child.exitCode===null&&!child.signalCode;i++)await pause(100);
  if(child.exitCode===null&&!child.signalCode){child.kill('SIGKILL');for(let i=0;i<30&&child.exitCode===null&&!child.signalCode;i++)await pause(100);}
  check(child.exitCode!==null||child.signalCode,'http_child_stopped');
}
export async function executeProductionRuntime(options){
  check(options.execute&&isAbsolute(options.pgBin)&&['.next','.next-verification'].includes(options.buildDir),'explicit_execution');
  const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|COMSPEC|PATHEXT|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMDRIVE|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG|TZ)$/i.test(key)||/^LC_/.test(key)));
  const binary=name=>join(options.pgBin,name+(process.platform==='win32'?'.exe':''));
  const version=await command(binary('postgres'),['--version'],cleanEnv,repository,5000);check(/\(PostgreSQL\) 16\./.test(version),'pg16_binary');
  const build=join(repository,options.buildDir),source=join(build,'standalone');
  check((await lstat(join(source,'server.js'))).isFile(),'standalone_server_available');
  const root=await realpath(await mkdtemp(join(tmpdir(),prefix)));await writeFile(join(root,marker),'reader-runtime-fixture-v1\n',{flag:'wx',mode:0o600});await assertRuntimeFixtureRoot(root);
  const cluster=join(root,'cluster'),runtime=join(root,'runtime'),password=randomBytes(32).toString('hex'),passwordFile=join(root,'fixture-password');
  const pgPort=await unusedPort(),httpPort=await unusedPort(),origin='http://127.0.0.1:'+httpPort;
  const url='postgresql://reader_runtime_fixture:'+password+'@127.0.0.1:'+pgPort+'/reader_runtime_fixture';
  const pgEnv={...cleanEnv,PGHOST:'127.0.0.1',PGPORT:String(pgPort),PGUSER:'reader_runtime_fixture',PGPASSWORD:password,PGDATABASE:'reader_runtime_fixture'};
  const bootstrap=randomBytes(32).toString('base64url'),ownerPassword=randomBytes(24).toString('hex'),modelKey=randomBytes(24).toString('hex');
  const env={...cleanEnv,NODE_ENV:'production',NEXT_TELEMETRY_DISABLED:'1',DATABASE_URL:url,APP_URL:origin,PORT:String(httpPort),HOSTNAME:'127.0.0.1',WB_MASTER_KEY:randomBytes(32).toString('hex'),WB_OWNER_SETUP_CODE_SHA256:createHash('sha256').update('reader-owner-claim-v1\0').update(bootstrap).digest('hex'),WB_MEDIA_DIR:join(root,'media'),ADMIN_TOKEN:randomBytes(32).toString('hex')};
  let initialized=false,pgStarted=false,pgStopped=false,child,client,completed=false;
  const phases=[],phase=name=>{phases.push(name);process.stderr.write(JSON.stringify({phase:name,ok:true})+'\n');};
  let cookie='';
  async function request(path,method='GET',body,headers={},authenticated=true){
    check(path.startsWith('/')&&!path.startsWith('//'),'local_http_path');
    const raw=body instanceof Uint8Array;
    const response=await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(20000),headers:{origin,...(authenticated&&cookie?{cookie}:{}),...(body===undefined||raw?{}:{'content-type':'application/json'}),...headers},...(body===undefined?{}:{body:raw?body:JSON.stringify(body)})});
    const bytes=new Uint8Array(await response.arrayBuffer()),text=new TextDecoder().decode(bytes);let value;try{value=JSON.parse(text);}catch{}
    return {response,status:response.status,bytes,text,value};
  }
  async function startServer(runtimeEnv){
    child=spawn(process.execPath,['server.js'],{cwd:runtime,env:runtimeEnv,windowsHide:true,stdio:['ignore','pipe','pipe']});
    // Consume output without retaining credentials, request bodies or raw DB errors.
    child.stdout.on('data',()=>{});child.stderr.on('data',()=>{});let startupError=false;child.on('error',()=>{startupError=true;});
    for(let i=0;i<100;i++){check(!startupError&&child.exitCode===null,'production_server_alive');try{const ready=await request('/api/health','GET',undefined,{},false);if(ready.status===200)return;}catch{}await pause(150);}
    throw new Error('Production runtime readiness did not succeed.');
  }
  try{
    await cp(source,runtime,{recursive:true,errorOnExist:true,force:false});
    for(const folder of ['public','scripts','docs','data'])await cp(join(repository,folder),join(runtime,folder),{recursive:true,force:true});
    await cp(join(build,'static'),join(runtime,options.buildDir,'static'),{recursive:true,errorOnExist:true,force:false});
    await mkdir(join(runtime,'src','lib','workbench'),{recursive:true});await cp(join(repository,'src','lib','workbench','schema-sql.mjs'),join(runtime,'src','lib','workbench','schema-sql.mjs'));
    await mkdir(env.WB_MEDIA_DIR);phase('copied_actual_standalone_and_docker_support');
    await writeFile(passwordFile,password+'\n',{flag:'wx',mode:0o600});
    await command(binary('initdb'),['-D',cluster,'-U','reader_runtime_fixture','--auth-host=scram-sha-256','--auth-local=trust','--encoding=UTF8','--locale=C','--pwfile='+passwordFile],cleanEnv);initialized=true;await rm(passwordFile);
    await command(binary('pg_ctl'),['-D',cluster,'-l',join(root,'postgres.log'),'-o','-h 127.0.0.1 -p '+pgPort,'-w','-t','15','start'],pgEnv,repository,20000);pgStarted=true;
    const adminUrl=new URL(url);adminUrl.pathname='/postgres';
    const pgVersion=await database(adminUrl.href,async db=>{const result=await db.query("SELECT current_setting('server_version_num')::int AS version");await db.query('CREATE DATABASE reader_runtime_fixture');return result.rows[0].version;});check(pgVersion>=160000&&pgVersion<170000,'pg16_server');
    await command(process.execPath,['scripts/migrate-deployment.mjs'],env,runtime);phase('packaged_deployment_migrations_succeeded');
    await startServer(env);phase('production_http_ready');
    let result=await request('/api/workbench/auth/status','GET',undefined,{},false);check(result.value?.initialized===false,'fresh_owner_absent');
    result=await request('/api/workbench/records/articles','GET',undefined,{},false);check(result.status===401,'anonymous_workbench_rejected');
    const identity={email:'runtime-owner@example.test',name:'Isolated runtime fixture',password:ownerPassword};
    result=await request('/api/workbench/auth/setup','POST',identity,{},false);check(result.status===403,'production_setup_token_gate');
    result=await request('/api/workbench/auth/setup','POST',{...identity,setupCode:bootstrap},{},false);check(result.status===201,'production_owner_setup');
    const setCookie=result.response.headers.get('set-cookie')||'';check(/HttpOnly/.test(setCookie)&&/SameSite=Strict/.test(setCookie),'session_cookie_protection');cookie=setCookie.split(';')[0];
    result=await request('/api/workbench/auth/status');check(result.value?.authenticated===true,'owner_cookie_works');phase('production_owner_token_and_session_verified');
    const record=async(kind,data)=>{const saved=await request('/api/workbench/records/'+kind,'POST',{data});check(saved.status===201,'create_'+kind);return saved.value.item;};
    const account=await record('accounts',{name:'Runtime fixture X',platform:'x',handle:'runtime_fixture',publishingMode:'manual'});
    const scoped=await request('/api/workbench/agents','POST',{name:'Runtime fixture scoped Agent',scopes:['mcp:use','articles:read','articles:write','topics:read','topics:write','projects:read','projects:write','variants:read','variants:write','metrics:read','metrics:write','analyses:read','tasks:write']});check(scoped.status===201,'scoped_agent_created');
    const agent=scoped.value.item;client=new Client({name:'Production runtime fixture',version:'1.0'});await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/api/mcp'),{requestInit:{headers:{authorization:'Bearer '+agent.token}}}));
    const tools=(await client.listTools()).tools.map(tool=>tool.name);check(tools.includes('create_article')&&!tools.includes('execute_publication'),'mcp_scopes_enforced');
    const call=async(name,args)=>{const value=await client.callTool({name,arguments:args});check(!value.isError,'mcp_'+name);return value.structuredContent;};
    const privateTitle='PRIVATE-RUNTIME-'+randomBytes(8).toString('hex');
    const articleInput={data:{title:privateTitle,source:'Local runtime fixture',url:'https://example.test/runtime-article',publishedAt:'2026-10-09T08:00:00+08:00'},idempotencyKey:'runtime-fixture-article-001'};
    const article=(await call('create_article',articleInput)).item;
    const duplicate=(await call('create_article',articleInput)).item;check(duplicate.id===article.id,'mcp_idempotency');
    const topic=(await call('create_topic',{data:{title:privateTitle+' topic',articleIds:[article.id],userViewpoint:'Fixture user view',status:'selected'},idempotencyKey:'runtime-fixture-topic-001'})).item;
    const project=(await call('create_project',{data:{title:privateTitle+' project',topicId:topic.id,articleIds:[article.id],accountIds:[account.id],context:'Local fixture original evidence',body:'Fixture source draft'},idempotencyKey:'runtime-fixture-project-001'})).item;
    const variant=(await call('create_variant',{data:{title:'Fixture independent X version',projectId:project.id,accountId:account.id,platform:'x',format:'x-post',body:'Fixture X draft',status:'draft'},idempotencyKey:'runtime-fixture-variant-001'})).item;
    result=await request('/api/workbench/records/variants/'+variant.id);check(result.value?.item?.data.projectId===project.id,'rest_mcp_shared_records');
    result=await request('/api/workbench/records/projects/'+project.id,'PATCH',{revision:1,data:{body:'Saved production-runtime draft'}});check(result.status===200&&result.value.item.revision===2,'cas_update');
    result=await request('/api/workbench/records/projects/'+project.id,'PATCH',{revision:1,data:{body:'Stale fixture draft'}});check(result.status===409,'cas_stale_rejected');
    result=await request('/api/workbench/ai','POST',{task:'creation',projectId:project.id,prompt:'Fixture must not invent a response'});check(result.status===409,'unconfigured_ai_reports_real_failure');phase('rest_mcp_linked_workflow_and_conflict_verified');
    const image=await sharp({create:{width:3,height:2,channels:3,background:'#0030a7'}}).png().toBuffer(),imageHash=createHash('sha256').update(image).digest('hex');
    result=await request('/api/workbench/assets','POST',image,{'content-type':'image/png','x-file-name':'runtime-fixture.png'});check(result.status===201,'private_original_uploaded');const asset=result.value.item;
    result=await request('/api/workbench/assets/'+asset.id,'GET',undefined,{},false);check(result.status===401,'private_original_denied_anonymous');
    result=await request('/api/workbench/assets/'+asset.id);check(result.status===200&&createHash('sha256').update(result.bytes).digest('hex')===imageHash&&/private/.test(result.response.headers.get('cache-control')||''),'original_byte_roundtrip');
    result=await request('/api/workbench/records/variants/'+variant.id,'PATCH',{revision:variant.revision,data:{mediaAssets:[asset.id]}});check(result.status===200,'portable_attachment_saved');const portableVariant=result.value.item;
    const portableRequest={projectId:project.id,variantId:variant.id,revision:portableVariant.revision,projectRevision:2};
    result=await request('/api/workbench/editor-export?preview=1','POST',portableRequest);check(result.status===200&&result.value.canExport===true&&result.value.images.length===1,'portable_export_preview');const exportFingerprint=result.value.fingerprint;
    result=await request('/api/workbench/editor-export','POST',{...portableRequest,fingerprint:exportFingerprint});check(result.status===200&&result.response.headers.get('content-type')==='application/zip','portable_export_download');
    const portableBytes=result.bytes,portableFiles=unzipSync(portableBytes),portableMetadata=JSON.parse(strFromU8(portableFiles['layout.acks.json'])).readerWorkbench;
    check(portableMetadata.assets.length===1&&createHash('sha256').update(portableFiles[portableMetadata.assets[0].path]).digest('hex')===imageHash,'portable_original_checksum');
    check(portableMetadata.platform==='x_post'&&portableMetadata.executionAuthorityIncluded===false,'portable_format_and_no_execution_authority');
    const importHeaders={'content-type':'application/zip','x-file-name':'runtime-fixture.reader.zip'};
    result=await request('/api/workbench/editor-import?dryRun=1','POST',portableBytes,importHeaders);check(result.status===200&&result.value.counts.missingAssets===0,'portable_import_preview');const importFingerprint=result.value.fingerprint;
    result=await request('/api/workbench/editor-import?fingerprint='+importFingerprint,'POST',portableBytes,importHeaders);check(result.status===200,'portable_import_confirmed');const importedVariantId=result.value.variant.id;
    result=await request('/api/workbench/records/variants/'+importedVariantId);check(result.value?.item?.data.platform==='x_post'&&result.value.item.data.mediaAssets.length===1&&result.value.item.data.status==='draft','portable_roundtrip_platform_and_attachment');phase('portable_originals_and_platform_roundtrip_verified');
    const model=await record('models',{name:'Disabled fixture model',enabled:false,baseUrl:'https://example.test/v1',model:'fixture-model'});
    result=await request('/api/workbench/records/models/'+model.id,'PATCH',{revision:model.revision,data:{name:'Encrypted fixture configuration'},secrets:{apiKey:modelKey}});check(result.status===200&&!result.text.includes(modelKey)&&result.value.item.secretsConfigured.includes('apiKey'),'credential_redaction');
    const metric=await record('metrics',{accountId:account.id,projectId:project.id,variantId:variant.id,asOf:'2026-10-09',source:'Fixture platform export',values:{followers:12},rawSource:{fixture:true}});
    result=await request('/api/workbench/metric-correction','POST',{id:metric.id,revision:metric.revision,data:{accountId:account.id,values:{followers:13}},reason:'Corrected fixture transcription'});check(result.status===200&&result.value.item.revision===2&&result.value.item.data.asOf==='2026-10-09','metric_correction_revision');
    result=await request('/api/workbench/records/metrics/'+metric.id+'/history');check(result.value?.items?.length===2,'metric_history_persisted');phase('private_media_secrets_and_metric_history_verified');
    const analysis=await record('analyses',{title:'Runtime fixture sourced analysis',accountId:account.id,metricIds:[metric.id],body:'Fixture interpretation; retain the saved business date and scope.'});
    const followupInput={analysisId:analysis.id,revision:analysis.revision,target:'task',title:'Runtime follow-up fixture',reason:'Verify saved evidence before the next content action',content:'Check this metric scope and original business date',idempotencyKey:'runtime-fixture-analysis-followup-001'};
    const followup=await call('derive_analysis',followupInput),followupAgain=await call('derive_analysis',followupInput);
    check(followup.item.id===followupAgain.item.id&&followup.item.data.type!=='publish'&&!followup.item.data.scheduledAt,'analysis_followup_idempotent_ordinary_task');
    check(followup.item.data.analysisSnapshot.metrics[0].revision===2&&followup.item.data.analysisSnapshot.metrics[0].data.asOf==='2026-10-09','analysis_exact_metric_revision_snapshot');phase('analysis_to_account_action_verified');
    await database(url,async db=>{await db.query("INSERT INTO page_views(session_id,path) VALUES($1,$2)",['fixture-private-session','/?page=create&id='+project.id+'&debug='+privateTitle]);const stored=await db.query('SELECT encrypted FROM wb_record_secrets WHERE record_id=$1',[model.id]);check(stored.rows.length===1&&!stored.rows[0].encrypted.includes(modelKey),'credential_encrypted_at_rest');});
    result=await request('/api/analytics','GET',undefined,{},false);check(result.status===401,'anonymous_detailed_analytics_rejected');
    result=await request('/api/analytics','GET',undefined,{authorization:'Bearer '+agent.token},false);check(result.status===403,'agent_detailed_analytics_rejected');
    result=await request('/api/analytics');check(result.status===200&&result.text.includes(project.id),'owner_can_read_retained_legacy_analytics');
    result=await request('/api/analytics','POST',{session_id:'fixture-new-private',path:'/?page=create&id='+project.id});check(result.value?.recorded===false,'new_private_path_not_collected');
    result=await request('/api/analytics','POST',{session_id:'fixture-safe-public',path:'/daily?topic=ai&date=2026-10-09&debug='+privateTitle,referrer:origin+'/?page=create&id='+project.id});check(result.value?.recorded===true,'public_reader_analytics_retained');
    await database(url,async db=>{const row=(await db.query("SELECT path,referrer FROM page_views WHERE session_id='fixture-safe-public'")).rows[0];check(row.path==='/daily?topic=ai&date=2026-10-09'&&row.referrer===origin,'persisted_public_path_projection');await db.query("INSERT INTO generation_runs(status,message,stats) VALUES('failed',$1,$2::jsonb)",[privateTitle,JSON.stringify({privateProject:project.id})]);});
    for(const path of ['/daily','/status','/api/status','/rss.xml']){result=await request(path,'GET',undefined,{},false);check(result.status===200&&!result.text.includes(privateTitle)&&!result.text.includes(project.id),'public_boundary_'+path);}
    result=await request('/?page=create&id='+project.id,'GET',undefined,{},false);check(result.status===200&&!result.text.includes(privateTitle),'anonymous_shell_has_no_private_record');
    const pageScripts=[...result.text.matchAll(/src="([^"]+\.js[^\"]*)"/g)].map(match=>match[1]);check(pageScripts.length>0,'production_js_present');result=await request(pageScripts[0],'GET',undefined,{},false);check(result.status===200&&/javascript/.test(result.response.headers.get('content-type')||''),'standalone_static_assets_present');
    for(let i=0;i<50;i++){result=await request('/api/workbench/health');if(result.value?.worker?.lastCompletedAt)break;await pause(200);}check(!!result.value?.worker?.lastCompletedAt&&result.value.worker.status!=='disabled','actual_production_worker_heartbeat');phase('public_boundaries_static_assets_and_worker_verified');
    await client.close();client=undefined;await stopServer(child);child=undefined;
    const restartedEnv={...env};delete restartedEnv.WB_OWNER_SETUP_CODE_SHA256;await startServer(restartedEnv);
    result=await request('/api/workbench/records/projects/'+project.id);check(result.value?.item?.data.body==='Saved production-runtime draft','session_and_draft_survive_restart');
    result=await request('/api/workbench/assets/'+asset.id);check(result.status===200&&createHash('sha256').update(result.bytes).digest('hex')===imageHash,'original_survives_restart');
    result=await request('/api/workbench/auth/login','POST',identity,{},false);check(result.status===200,'owner_login_without_setup_token');cookie=(result.response.headers.get('set-cookie')||'').split(';')[0];
    const modelCurrent=(await request('/api/workbench/records/models/'+model.id)).value.item;result=await request('/api/workbench/records/models/'+model.id,'PATCH',{revision:modelCurrent.revision,data:{name:'Reopened encrypted fixture'},secrets:{extra:randomBytes(16).toString('hex')}});check(result.status===200&&result.value.item.secretsConfigured.includes('apiKey'),'credential_decrypt_after_restart');
    result=await request('/api/workbench/agents/'+agent.id,'DELETE');check(result.status===200,'agent_revoked');result=await request('/api/workbench/records/articles','GET',undefined,{authorization:'Bearer '+agent.token},false);check(result.status===401,'revocation_persisted');
    result=await request('/api/workbench/auth/logout','POST',{});check(result.status===200,'owner_logout');result=await request('/api/workbench/records/projects/'+project.id);check(result.status===401,'logout_invalidates_cookie');phase('restart_persistence_bootstrap_removal_and_revocation_verified');
    completed=true;return {fixtureOnly:true,productionDataUsed:false,platformWrites:0,pg16ServerVersion:pgVersion,buildId:(await readFile(join(build,'BUILD_ID'),'utf8')).trim(),phases,privateMediaSha256:imageHash,verified:{productionMode:true,restAndMcp:true,privatePublicBoundary:true,ownerAndAgent:true,persistentRestart:true,workerHeartbeat:true,encryptedSecrets:true,portableRoundtrip:true},linuxContainerVerified:false};
  }finally{
    if(client)try{await client.close();}catch{}
    let serverStopped=true;try{await stopServer(child);}catch{serverStopped=false;}
    if(initialized){try{await command(binary('pg_ctl'),['-D',cluster,'-m','fast','-w','-t','10','stop'],pgEnv,repository,15000);pgStopped=true;}catch{if(!pgStarted)try{await lstat(join(cluster,'postmaster.pid'));}catch{pgStopped=true;}}}else pgStopped=true;
    check(serverStopped&&pgStopped,'fixture_processes_stopped_before_cleanup');await assertRuntimeFixtureRoot(root);await rm(root,{recursive:true,force:false});
    if(!completed)process.stderr.write(JSON.stringify({phase:'fixture_cleanup',ok:true})+'\n');
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  (async()=>{const options=parseRuntimeOptions(process.argv.slice(2));console.log(JSON.stringify(options.execute?await executeProductionRuntime(options):runtimePlan,null,2));})().catch(error=>{console.error(error instanceof Error?error.message:'Production runtime fixture failed.');process.exitCode=1;});
}
