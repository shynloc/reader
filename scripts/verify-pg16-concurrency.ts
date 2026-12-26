/** Explicit, disposable PG16 fixture only. Never point this at a working database. */
import assert from 'node:assert/strict';
import {fork,execFile,type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,statSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {createServer,type Server} from 'node:http';
import pg from 'pg';
import type {Actor,RecordData} from '../src/lib/workbench/types';

type Command={mode:'sync'|'collect'|'budget'|'execute'|'native';actor:Actor;taskId?:string;body?:RecordData;task?:'creation'|'analysis';maxTokens?:number};
type ChildResult={pid:number;backendPid:number;result:Record<string,any>};
const execute=promisify(execFile),filename=fileURLToPath(import.meta.url);
let phase='fixture_guard';
function fail(code:string):never{throw Object.assign(new Error(code),{fixtureCode:code});}
function guard(){
  let url:URL;try{url=new URL(process.env.DATABASE_URL||'');}catch{fail('fixture_guard_refused');}
  const root=process.env.DR_FIXTURE_ROOT||'';
  if(process.env.WB_PG16_FIXTURE_ONLY!=='1'||process.env.LOCAL_PGLITE_PATH||!['postgres:','postgresql:'].includes(url.protocol)||url.hostname!=='127.0.0.1'||!/^\/reader_fixture_[a-z0-9_]{1,60}$/.test(url.pathname)||url.search||url.hash||!root||!existsSync(root)||!statSync(root).isDirectory()||!existsSync(join(resolve(root),'.reader-dr-fixture'))||(process.env.WB_MASTER_KEY||'').length<32)fail('fixture_guard_refused');
  Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177',WB_WORKER_ENABLED:'0'});
  return {database:url.pathname.slice(1),root:resolve(root)};
}
async function closePool(){const state=globalThis as unknown as {readerPool?:pg.Pool};await state.readerPool?.end();delete state.readerPool;}
function safeCode(error:unknown){const item=error as {fixtureCode?:string;code?:string};return item.fixtureCode|| (item.code==='ERR_ASSERTION'?'fixture_assertion_failed':typeof item.code==='string'&&/^[a-zA-Z0-9_]{1,80}$/.test(item.code)?item.code:'fixture_verification_failed');}

async function child(){
  guard();const {query}=await import('../src/lib/db');const {ensureWorkbenchSchema}=await import('../src/lib/workbench/schema');
  await ensureWorkbenchSchema();const backendPid=(await query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  process.send?.({type:'ready',pid:process.pid,backendPid});
  process.once('message',async(value:Command)=>{
    try{
      let result:Record<string,any>;
      if(value.mode==='sync'){
        const {syncReaderDatabase}=await import('../src/lib/workbench/reader-sync');result=await syncReaderDatabase(value.actor,{digestBatchSize:10,itemBatchSize:100});
      }else if(value.mode==='collect'){
        const {ingestCollectedArticle}=await import('../src/lib/workbench/article-ingest');
        const round=String(value.body?.round||'first');
        result=await ingestCollectedArticle({...value.actor,type:'agent',scopes:['articles:write']},{title:'PG16 shared article contender '+process.pid,url:'https://example.test/pg16-shared?article=1&utm_source='+process.pid,summary:'Fixture-only concurrent collection'},
          {type:'rss',sourceKey:'https://example.test/feed/'+process.pid,itemKey:'shared-article',sourceId:'fixture-rss-'+round+'-'+process.pid,name:'Fixture feed '+process.pid});
      }else if(value.mode==='budget'){
        const {reserveExecution}=await import('../src/lib/workbench/execution-policy');
        try{await reserveExecution(value.actor,{task:value.task!,resourceId:'pg16-fixture-'+value.task,maxTokens:value.maxTokens});result={allowed:true};}
        catch(error){if((error as {code?:string}).code!=='execution_budget_exceeded')throw error;result={allowed:false,code:'execution_budget_exceeded'};}
      }else{
        const {executePublicationTask,preparePublication}=await import('../src/lib/workbench/publishing');
        const outcome=value.mode==='execute'?await executePublicationTask(value.taskId!,value.actor):await preparePublication(value.actor,value.body!);
        result={taskId:outcome.item.id,status:outcome.item.data.status};
      }
      await closePool();process.send?.({type:'result',pid:process.pid,backendPid,result});process.disconnect?.();
    }catch(error){await closePool().catch(()=>{});process.send?.({type:'failed',code:safeCode(error)});process.disconnect?.();process.exitCode=1;}
  });
}

/** Each contender has a separate Node process and PG connection; IPC is a start barrier. */
async function contend(command:Command,count=4):Promise<ChildResult[]>{
  const processes:ChildProcess[]=[],ready=new Set<number>();
  const waiting=Array.from({length:count},()=>new Promise<ChildResult>((resolveResult,reject)=>{
    // fork passes spawn options through; the local Node typings omit windowsHide.
    const childOptions={execArgv:['--import','tsx'],env:{...process.env},windowsHide:true,silent:true};
    const processChild=fork(filename,['--child'],childOptions);processes.push(processChild);let done=false;
    const timer=setTimeout(()=>{processChild.kill();reject(new Error('fixture_child_timeout'));},25_000);
    processChild.on('message',(message:any)=>{
      if(message.type==='ready'){ready.add(message.pid);if(ready.size===count)for(const participant of processes)participant.send(command);}
      else if(message.type==='result'){done=true;clearTimeout(timer);resolveResult({pid:message.pid,backendPid:message.backendPid,result:message.result});}
      else if(message.type==='failed'){done=true;clearTimeout(timer);reject(Object.assign(new Error('fixture_child_failed'),{fixtureCode:typeof message.code==='string'&&/^[a-zA-Z0-9_]{1,80}$/.test(message.code)?'fixture_child_'+message.code:'fixture_child_failed'}));}
    });
    processChild.once('error',()=>{done=true;clearTimeout(timer);reject(new Error('fixture_child_failed'));});
    processChild.once('exit',()=>{clearTimeout(timer);if(!done)reject(new Error('fixture_child_exited'));});
    // Do not forward raw diagnostics: they could include connection parameters.
    processChild.stdout?.resume();processChild.stderr?.resume();
  }));
  try{const results=await Promise.all(waiting);assert.equal(new Set(results.map(item=>item.pid)).size,count);assert.equal(new Set(results.map(item=>item.backendPid)).size,count);return results;}
  finally{for(const participant of processes)if(participant.exitCode===null)participant.kill();}
}
const participantEvidence=(results:ChildResult[])=>results.map(({pid,backendPid})=>({pid,backendPid}));

async function main(){
  const fixture=guard(),preflight=new pg.Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:3000,query_timeout:5000});let server:Server|undefined,preflightClosed=false;
  try{
    await preflight.connect();
    const serverVersion=Number((await preflight.query<{version:string}>("SELECT current_setting('server_version_num') AS version")).rows[0].version);assert.equal(Math.floor(serverVersion/10000),16);
    for(const table of ['wb_users','wb_records','digests']){
      const exists=(await preflight.query<{name:string|null}>('SELECT to_regclass($1)::text AS name',[table])).rows[0].name;
      if(exists&&Number((await preflight.query<{count:string}>('SELECT COUNT(*)::text AS count FROM '+table)).rows[0].count)>0)fail('fixture_database_not_empty');
    }
    await preflight.end();preflightClosed=true;
    phase='fixture_schema';await execute(process.execPath,['scripts/migrate.mjs'],{cwd:process.cwd(),env:{...process.env},windowsHide:true,timeout:20_000,maxBuffer:64_000});
    const {query}=await import('../src/lib/db'),{ensureWorkbenchSchema}=await import('../src/lib/workbench/schema'),{setupOwner}=await import('../src/lib/workbench/auth');await ensureWorkbenchSchema();
    const request=new Request('http://127.0.0.1:4177/api/workbench/auth/setup',{method:'POST',headers:{Origin:'http://127.0.0.1:4177'}}),setup=await setupOwner(request,{email:'pg16-fixture@example.test',name:'PG16 fixture Owner',password:randomBytes(24).toString('hex')});
    const actor:Actor={id:setup.user.id,name:setup.user.name,type:'owner',scopes:['*']};
    const {syncReaderDatabase}=await import('../src/lib/workbench/reader-sync'),{createRecord,getRecord,updateRecord,deleteRecord}=await import('../src/lib/workbench/records');
    // Install real triggers and finish an empty bootstrap before the synchronized race.
    assert.equal((await syncReaderDatabase(actor,{force:true})).status,'healthy');
    const theme=(await query<{id:number}>("INSERT INTO topics(name,slug,query_hints) VALUES('PG16 fixture theme','pg16-fixture','Fixture only') RETURNING id")).rows[0],digest=(await query<{id:number}>("INSERT INTO digests(topic_id,digest_date,status) VALUES($1,'2026-10-28','ready') RETURNING id",[theme.id])).rows[0];
    const sourceItems:number[]=[];for(let index=0;index<12;index++)sourceItems.push((await query<{id:number}>('INSERT INTO digest_items(digest_id,title,summary,source_url) VALUES($1,$2,$3,$4) RETURNING id',[digest.id,'PG16 source '+index,'Fixture original summary','https://example.test/pg16-source-'+index])).rows[0].id);
    phase='reader_sync_race';await query('UPDATE wb_reader_sync_state SET next_run_at=NULL WHERE id=1');const first=await contend({mode:'sync',actor});assert.equal(first.filter(item=>item.result.attempted).length,1);assert.equal(first.reduce((sum,item)=>sum+Number(item.result.created),0),12);assert.ok(first.every(item=>!item.result.errorCode));
    const mappings=(await query<{article_id:string;local_item_id:number}>('SELECT article_id,local_item_id FROM wb_reader_item_map ORDER BY local_item_id')).rows;assert.equal(mappings.length,12);
    const owned=await getRecord('articles',mappings[0].article_id,actor),edited=await updateRecord('articles',owned.id,{title:'Owner-protected title',read:true},owned.revision,actor);const archived=await getRecord('articles',mappings[1].article_id,actor);await deleteRecord('articles',archived.id,archived.revision,actor);
    await query('UPDATE digest_items SET title=$2,summary=$3 WHERE id=$1',[sourceItems[0],'Changed source title','Changed source summary']);await query('UPDATE digest_items SET summary=$2 WHERE id=$1',[sourceItems[1],'Archived source changed']);
    const late=(await query<{id:number}>("INSERT INTO digest_items(digest_id,title,source_url) VALUES($1,'PG16 late item','https://example.test/pg16-late') RETURNING id",[digest.id])).rows[0];
    await query('UPDATE wb_reader_sync_state SET next_run_at=NULL WHERE id=1');const second=await contend({mode:'sync',actor});assert.equal(second.filter(item=>item.result.attempted).length,1);assert.equal(second.reduce((sum,item)=>sum+Number(item.result.created),0),1);assert.ok(second.every(item=>!item.result.errorCode));
    const preserved=await getRecord('articles',owned.id,actor);assert.equal(preserved.data.title,'Owner-protected title');assert.equal(preserved.revision,edited.revision);assert.equal(preserved.data.read,true);assert.ok((await query('SELECT deleted_at FROM wb_records WHERE id=$1',[archived.id])).rows[0].deleted_at);assert.equal((await query('SELECT * FROM wb_reader_item_map WHERE local_item_id=$1',[late.id])).rows.length,1);
    assert.equal(Number((await query<{count:string}>("SELECT COUNT(*)::text AS count FROM wb_audit WHERE action='reader.synced'")).rows[0].count),13);assert.equal((await query("SELECT resource_id FROM wb_audit WHERE action='reader.synced' GROUP BY resource_id HAVING COUNT(*)>1")).rows.length,0);
    const reader={firstCreated:12,lateCreated:1,ownerEditPreserved:true,archivePreserved:true,singleSyncAuditPerArticle:true,rounds:[participantEvidence(first),participantEvidence(second)]};

    phase='article_ingestion_identity_race';
    const collectionRace=await contend({mode:'collect',actor,body:{round:'first'}});
    assert.equal(collectionRace.filter(item=>item.result.created).length,1);assert.equal(new Set(collectionRace.map(item=>item.result.articleId)).size,1);
    const sharedId=String(collectionRace[0].result.articleId),shared=await getRecord('articles',sharedId,actor);
    assert.equal(shared.revision,1);assert.equal(Number((await query<{count:string}>("SELECT COUNT(*)::text AS count FROM wb_article_ingest_keys WHERE kind='origin' AND article_id=$1",[sharedId])).rows[0].count),4);
    assert.equal(Number((await query<{count:string}>('SELECT COUNT(*)::text AS count FROM wb_record_versions WHERE record_id=$1',[sharedId])).rows[0].count),1);
    assert.equal(Number((await query<{count:string}>("SELECT COUNT(*)::text AS count FROM wb_audit WHERE action='article.collected' AND resource_id=$1",[sharedId])).rows[0].count),1);
    const sharedEdited=await updateRecord('articles',sharedId,{title:'Owner-protected shared article',content:'Owner-protected shared body',summary:'Owner-protected shared summary',read:true,starred:true},shared.revision,actor);await deleteRecord('articles',sharedId,sharedEdited.revision,actor);
    const beforeCollectionArchive=(await query('SELECT data,revision,deleted_at FROM wb_records WHERE id=$1',[sharedId])).rows[0];
    const collectionArchivedRace=await contend({mode:'collect',actor,body:{round:'archived'}});
    assert.ok(collectionArchivedRace.every(item=>item.result.created===false&&item.result.archived===true&&item.result.articleId===sharedId));
    assert.deepEqual((await query('SELECT data,revision,deleted_at FROM wb_records WHERE id=$1',[sharedId])).rows[0],beforeCollectionArchive);
    assert.equal(Number((await query<{count:string}>("SELECT COUNT(*)::text AS count FROM wb_article_ingest_keys WHERE kind='origin' AND article_id=$1",[sharedId])).rows[0].count),8);
    const collection={uniqueArticleCreates:1,initialOrigins:4,originsAfterArchive:8,ownerBodyAndReadFlagsPreserved:true,archiveNotResurrected:true,writeOnlyScope:true,rounds:[participantEvidence(collectionRace),participantEvidence(collectionArchivedRace)]};

    phase='execution_budget_race';const {getExecutionPolicy,updateExecutionPolicy,getExecutionUsage}=await import('../src/lib/workbench/execution-policy'),current=await getExecutionPolicy(actor);current.policy.tasks.creation.day.calls=10;current.policy.tasks.creation.day.tokens=100;current.policy.tasks.analysis.day.calls=2;current.policy.tasks.analysis.day.tokens=1000;await updateExecutionPolicy(actor,{revision:current.revision,policy:current.policy});
    const tokenRace=await contend({mode:'budget',actor,task:'creation',maxTokens:60}),callRace=await contend({mode:'budget',actor,task:'analysis',maxTokens:60});assert.equal(tokenRace.filter(item=>item.result.allowed).length,1);assert.equal(callRace.filter(item=>item.result.allowed).length,2);
    const usage=await getExecutionUsage(actor),creation=usage.summary.day.byTask.creation,analysis=usage.summary.day.byTask.analysis;assert.equal(creation.calls,1);assert.equal(creation.reservedTokens,60);assert.equal(analysis.calls,2);assert.equal(analysis.reservedTokens,120);assert.equal(creation.actualTokens,0);
    const budget={tokenAllowed:1,tokenBlocked:3,tokenReserved:60,callAllowed:2,callBlocked:2,actualTokensReported:0,rounds:[participantEvidence(tokenRace),participantEvidence(callRace)]};

    phase='publication_fixture';let ordinaryWrites=0,nativeDraftWrites=0,nativePublicWrites=0;let wp:Record<string,any>|undefined;
    server=createServer(async(req,res)=>{try{const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const bytes=Buffer.concat(chunks),body=bytes.length?JSON.parse(bytes.toString()):{},path=req.url||'';res.setHeader('Content-Type','application/json');
      if(path==='/capabilities'){res.end(JSON.stringify({protocol:'reader-publisher-v1',platforms:['wordpress'],actions:['draft','publish']}));return;}
      if(path==='/publications'&&req.method==='POST'){ordinaryWrites++;await new Promise(resolve=>setTimeout(resolve,250));res.end(JSON.stringify({id:'fixture-http-publication',status:'published',url:'https://example.test/fixture-http'}));return;}
      if(path==='/wp-json/wp/v2/users/me?context=edit'){res.end(JSON.stringify({id:1,slug:'fixture',capabilities:{edit_posts:true,publish_posts:true}}));return;}
      const returned=()=>({id:501,status:wp!.status,title:{raw:wp!.title},content:{raw:wp!.content},excerpt:{raw:wp!.excerpt||''},slug:wp!.slug||'fixture',tags:wp!.tags||[],categories:wp!.categories||[],featured_media:wp!.featured_media||0,link:'https://example.test/fixture-native'});
      if(path==='/wp-json/wp/v2/posts'&&req.method==='POST'){nativeDraftWrites++;wp={...body};res.end(JSON.stringify(returned()));return;}
      if(path==='/wp-json/wp/v2/posts/501?context=edit'&&req.method==='GET'&&wp){res.end(JSON.stringify(returned()));return;}
      if(path==='/wp-json/wp/v2/posts/501'&&req.method==='POST'&&wp){assert.deepEqual(body,{status:'publish'});nativePublicWrites++;wp={...wp,...body};await new Promise(resolve=>setTimeout(resolve,250));res.end(JSON.stringify(returned()));return;}
      res.statusCode=404;res.end('{}');
    }catch{res.statusCode=500;res.end('{}');}});await new Promise<void>(resolve=>server!.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
    const fixtureRecords=async(transport:'http'|'wordpress')=>{const connector=await createRecord('connectors',{name:'PG16 local fixture '+transport,transport,baseUrl:base,username:'fixture',apiKey:'fixture-only-password',timeoutMs:3000},actor),account=await createRecord('accounts',{name:'PG16 fixture account',platform:'wordpress',handle:'fixture',connectorId:connector.id},actor),project=await createRecord('projects',{title:'PG16 publication fixture'},actor),variant=await createRecord('variants',{title:'PG16 fixture article',body:'## Fixture\n\nLocal-only publication concurrency check.',platform:'wordpress',projectId:project.id},actor);return {connector,account,variant};};
    const {preparePublication,executePublicationTask}=await import('../src/lib/workbench/publishing');const standard=await fixtureRecords('http'),due=Date.now()+800,scheduled=(await preparePublication(actor,{variantId:standard.variant.id,revision:standard.variant.revision,accountId:standard.account.id,action:'schedule',scheduledAt:new Date(due).toISOString()})).item;if(Date.now()<=due)await new Promise(resolve=>setTimeout(resolve,due-Date.now()+10));
    phase='publication_task_claim_race';const taskRace=await contend({mode:'execute',actor,taskId:scheduled.id});assert.equal(ordinaryWrites,1);assert.equal((await getRecord('tasks',scheduled.id,actor)).data.status,'published');await executePublicationTask(scheduled.id,actor);assert.equal(ordinaryWrites,1);
    phase='publication_native_guard_race';const native=await fixtureRecords('wordpress'),draft=(await preparePublication(actor,{variantId:native.variant.id,revision:native.variant.revision,accountId:native.account.id,action:'draft'})).item;assert.equal(draft.data.status,'draft');assert.equal(nativeDraftWrites,1);
    const nativeBody={variantId:native.variant.id,revision:native.variant.revision,accountId:native.account.id,action:'publish',fromDraftTaskId:draft.id},nativeRace=await contend({mode:'native',actor,body:nativeBody});assert.equal(nativePublicWrites,1);assert.equal(new Set(nativeRace.map(item=>item.result.taskId)).size,1);const publicTaskId=nativeRace[0].result.taskId;assert.equal((await getRecord('tasks',publicTaskId,actor)).data.status,'published');
    const changed=await updateRecord('variants',native.variant.id,{status:'reviewed'},native.variant.revision,actor),again=await preparePublication(actor,{...nativeBody,revision:changed.revision});assert.equal(again.item.id,publicTaskId);assert.equal(nativePublicWrites,1);assert.equal(nativeDraftWrites,1);assert.equal((await query('SELECT native_key FROM wb_publication_draft_state WHERE public_task_id=$1',[publicTaskId])).rows.length,1);
    const publishing={ordinaryRemoteWrites:ordinaryWrites,nativeDraftCreates:nativeDraftWrites,nativeRemotePublishes:nativePublicWrites,originalRemoteIdReused:true,changedRevisionDidNotRepublish:true,rounds:[participantEvidence(taskRace),participantEvidence(nativeRace)]};
    phase='complete';return {ok:true,fixtureOnly:true,database:fixture.database,serverVersion,independentOSProcesses:true,reader,collection,budget,publishing};
  }finally{if(!preflightClosed)await preflight.end().catch(()=>{});if(server)await new Promise<void>(resolve=>{server!.close(()=>resolve());server!.closeAllConnections();});await closePool();}
}

if(process.argv.includes('--child')){
  child().catch(async error=>{await closePool().catch(()=>{});process.send?.({type:'failed',code:safeCode(error)});process.stderr.write(JSON.stringify({ok:false,code:safeCode(error),phase})+'\n');process.exitCode=1;process.disconnect?.();});
}else{
  main().then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(error=>{process.stderr.write(JSON.stringify({ok:false,code:safeCode(error),phase})+'\n');process.exitCode=1;});
}
