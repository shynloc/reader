import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {GET,POST,PATCH,DELETE} from '../src/app/api/workbench/[...path]/route';
import {query} from '../src/lib/db';
import {createRecord,getRecordSecrets,updateRecord} from '../src/lib/workbench/records';
import {requireActor} from '../src/lib/workbench/auth';

const origin='http://127.0.0.1:4177';
mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-test-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
process.env.APP_URL=origin;
Object.assign(process.env,{NODE_ENV:'test'});
let cookie='';
const invoke=async(method:string,path:string,body?:unknown,headers:Record<string,string>={})=>{
  const request=new Request(origin+'/api/workbench/'+path,{method,headers:{origin,'content-type':'application/json',...(cookie?{cookie}:{}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const handler=method==='GET'?GET:method==='POST'?POST:method==='PATCH'?PATCH:DELETE;
  const response=await handler(request,{params:Promise.resolve({path:path.split('?')[0].split('/')})});
  return {response,body:await response.json()};
};

test('workbench identity, persistent records, revisions and client boundaries',async(t)=>{
  let articleId='',projectId='',modelId='',agentToken='',agentId='';
  await t.test('anonymous access and cross-origin setup are rejected',async()=>{
    let result=await invoke('GET','auth/status');assert.equal(result.body.initialized,false);assert.equal(result.body.authenticated,false);
    result=await invoke('GET','records/articles');assert.equal(result.response.status,401);
    result=await invoke('POST','auth/setup',{email:'owner@example.test',password:'Local integration fixture!2026'},{origin:'https://untrusted.example.test'});assert.equal(result.response.status,403);
  });
  await t.test('owner initializes once, session is server-side and secure attributes are present',async()=>{
    const credentials={email:'owner@example.test',password:'Local integration fixture!2026',name:'Integration Fixture'};
    const result=await invoke('POST','auth/setup',credentials);assert.equal(result.response.status,201);
    const header=result.response.headers.get('set-cookie')||'';assert.match(header,/HttpOnly/);assert.match(header,/SameSite=Strict/);cookie=header.split(';')[0];
    assert.equal(JSON.stringify(result.body).includes('password'),false);
    const second=await invoke('POST','auth/setup',credentials);assert.equal(second.response.status,409);
    const status=await invoke('GET','auth/status');assert.equal(status.body.authenticated,true);
    const rows=await query('SELECT password_hash FROM wb_users');assert.match(rows.rows[0].password_hash,/^scrypt:/);assert.equal(rows.rows[0].password_hash.includes(credentials.password),false);
    const sessions=await query('SELECT token_hash FROM wb_sessions');assert.equal(sessions.rows[0].token_hash.includes(cookie.split('=')[1]),false);
  });
  await t.test('record creation is idempotent and a changed payload conflicts',async()=>{
    const payload={data:{title:'Integration material',url:'https://example.test/article',summary:'Test fixture'}};
    const first=await invoke('POST','records/articles',payload,{'idempotency-key':'test-article-001'});assert.equal(first.response.status,201);articleId=first.body.item.id;
    const second=await invoke('POST','records/articles',payload,{'idempotency-key':'test-article-001'});assert.equal(second.body.item.id,articleId);
    const conflict=await invoke('POST','records/articles',{data:{title:'Different fixture'}},{'idempotency-key':'test-article-001'});assert.equal(conflict.response.status,409);
    const all=await invoke('GET','records/articles');assert.equal(all.body.items.length,1);
  });
  await t.test('revision conflict prevents lost updates and history preserves versions',async()=>{
    let result=await invoke('PATCH',`records/articles/${articleId}`,{revision:1,data:{starred:true}});assert.equal(result.body.item.revision,2);
    result=await invoke('PATCH',`records/articles/${articleId}`,{revision:1,data:{starred:false}});assert.equal(result.response.status,409);
    const history=await invoke('GET',`records/articles/${articleId}/history`);assert.equal(history.body.items.length,2);assert.equal(history.body.items[0].data.starred,true);
    const current=await invoke('GET',`records/articles/${articleId}`);assert.equal(current.body.item.data.title,'Integration material');assert.equal(current.body.item.data.starred,true);
  });
  await t.test('links are validated across the content flow',async()=>{
    const bad=await invoke('POST','records/topics',{data:{title:'Bad link',articleIds:['missing-id']}});assert.equal(bad.response.status,400);
    const topic=await invoke('POST','records/topics',{data:{title:'Integration angle',articleIds:[articleId]}});assert.equal(topic.response.status,201);
    const project=await invoke('POST','records/projects',{data:{title:'Integration draft',topicId:topic.body.item.id}});assert.equal(project.response.status,201);projectId=project.body.item.id;
    const variant=await invoke('POST','records/variants',{data:{title:'Fixture version',projectId,platform:'wechat',body:'# Fixture'}});assert.equal(variant.response.status,201);
  });
  await t.test('credentials are encrypted separately and absent from public rows and history',async()=>{
    const secret='not-a-real-key-integration-fixture';
    const model=await invoke('POST','records/models',{data:{name:'Fixture model',baseUrl:'https://example.test/v1',apiKey:secret,headers:{Authorization:'Bearer fixture','X-API-Key':'fixture-header-secret'}}});assert.equal(model.response.status,201);modelId=model.body.item.id;
    assert.deepEqual(model.body.item.secretsConfigured,['apiKey','headers.Authorization','headers.X-API-Key']);assert.equal(JSON.stringify(model.body).includes(secret),false);assert.equal(JSON.stringify(model.body).includes('fixture-header-secret'),false);
    const rows=await query('SELECT r.data,s.encrypted FROM wb_records r JOIN wb_record_secrets s ON s.record_id=r.id WHERE r.id=$1',[modelId]);assert.equal(JSON.stringify(rows.rows).includes(secret),false);assert.match(rows.rows[0].encrypted,/^v1\./);
    assert.equal((await getRecordSecrets('models',modelId)).apiKey,secret);
    const history=await invoke('GET',`records/models/${modelId}/history`);assert.equal(JSON.stringify(history.body).includes(secret),false);
    const embedded=await invoke('POST','records/models',{data:{name:'Unsafe fixture',baseUrl:'https://user:password@example.test/v1'}});assert.equal(embedded.response.status,400);assert.equal(embedded.body.code,'credentials_in_service_url');
    const queryKey=await invoke('POST','records/models',{data:{name:'Unsafe fixture',baseUrl:'https://example.test/v1?api_key=private'}});assert.equal(queryKey.response.status,400);
  });
  await t.test('agents receive explicit scopes, cannot read settings, and can be revoked',async()=>{
    const created=await invoke('POST','agents',{name:'Fixture client',scopes:['articles:read','topics:write']});assert.equal(created.response.status,201);agentToken=created.body.item.token;agentId=created.body.item.id;
    const read=await invoke('GET','records/articles',undefined,{authorization:'Bearer '+agentToken});assert.equal(read.response.status,200);
    const denied=await invoke('GET','records/models',undefined,{authorization:'Bearer '+agentToken});assert.equal(denied.response.status,403);
    const mutation=await invoke('PATCH',`records/articles/${articleId}`,{revision:2,data:{title:'Unauthorized'}},{authorization:'Bearer '+agentToken});assert.equal(mutation.response.status,403);
    const revoked=await invoke('DELETE',`agents/${agentId}`);assert.equal(revoked.response.status,200);
    const after=await invoke('GET','records/articles',undefined,{authorization:'Bearer '+agentToken});assert.equal(after.response.status,401);
    const listed=await invoke('GET','agents');assert.equal(JSON.stringify(listed.body).includes(agentToken),false);
  });
  await t.test('account writers cannot grant themselves publishing or change the target identity',async()=>{
    const created=await invoke('POST','records/accounts',{data:{name:'Protected publication account',platform:'x',handle:'fixture_owner',username:'fixture_owner',externalId:'fixture-owner-id',connectorId:'fixture-connector',agentPublishPolicy:'allow'}});assert.equal(created.response.status,201);const account=created.body.item;
    const agent=await invoke('POST','agents',{name:'Account strategy writer',scopes:['accounts:read','accounts:write','publish:execute']});assert.equal(agent.response.status,201);const headers={authorization:'Bearer '+agent.body.item.token};
    const edited=await invoke('PATCH',`records/accounts/${account.id}`,{revision:1,data:{positioning:'Fixture strategy update'}},headers);assert.equal(edited.response.status,200);
    for(const data of [{agentPublishPolicy:'deny'},{connectorId:'another-connector'},{platform:'wechat'},{handle:'another-account'},{username:'another-user'},{externalId:'another-id'}]){
      const changed=await invoke('PATCH',`records/accounts/${account.id}`,{revision:2,data},headers);assert.equal(changed.response.status,403);assert.equal(changed.body.code,'account_config_owner_required');
    }
    const selfAuthorized=await invoke('POST','records/accounts',{data:{name:'Self-authorized fixture',agentPublishPolicy:'allow'}},headers);assert.equal(selfAuthorized.response.status,403);assert.equal(selfAuthorized.body.code,'account_config_owner_required');
    const actor=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers}));
    await assert.rejects(()=>updateRecord('accounts',account.id,{name:'Replacement drops protected fields'},2,actor,{replace:true}),e=>(e as {code:string}).code==='account_config_owner_required');
    const unchanged=await invoke('GET',`records/accounts/${account.id}`);assert.equal(unchanged.body.item.data.agentPublishPolicy,'allow');assert.equal(unchanged.body.item.data.handle,'fixture_owner');assert.equal(unchanged.body.item.revision,2);
    const ownerChange=await invoke('PATCH',`records/accounts/${account.id}`,{revision:2,data:{agentPublishPolicy:'deny'}});assert.equal(ownerChange.response.status,200);
    const selfGrant=await invoke('PATCH',`records/accounts/${account.id}`,{revision:3,data:{agentPublishPolicy:'allow'}},headers);assert.equal(selfGrant.response.status,403);
  });
  await t.test('cookie mutations need matching Origin; invalid fields do not get stored',async()=>{
    const denied=await invoke('PATCH',`records/articles/${articleId}`,{revision:2,data:{starred:false}},{origin:'https://untrusted.example.test'});assert.equal(denied.response.status,403);
    const invalid=await invoke('POST','records/articles',{data:{title:''}});assert.equal(invalid.response.status,400);
    const unsafe=await invoke('POST','records/articles',{data:JSON.parse('{"title":"bad","__proto__":{"x":1}}')});assert.equal(unsafe.response.status,400);
    const deleted=await invoke('DELETE',`records/projects/${projectId}?revision=1`);assert.equal(deleted.response.status,200);
    const missing=await invoke('GET',`records/projects/${projectId}`);assert.equal(missing.response.status,404);
    const physical=await query('SELECT deleted_at FROM wb_records WHERE id=$1',[projectId]);assert.ok(physical.rows[0].deleted_at);
  });
  await t.test('audit and counts are real; logout invalidates session',async()=>{
    const audit=await invoke('GET','audit');assert.ok(audit.body.items.length>=8);assert.equal(JSON.stringify(audit.body).includes(agentToken),false);
    const state=await invoke('GET','bootstrap');assert.equal(state.body.counts.articles,1);
    const logout=await invoke('POST','auth/logout',{});assert.equal(logout.response.status,200);
    const denied=await invoke('GET','records/articles');assert.equal(denied.response.status,401);
    const bad=await invoke('POST','auth/login',{email:'owner@example.test',password:'Wrong password fixture!'});assert.equal(bad.response.status,401);
    const login=await invoke('POST','auth/login',{email:'owner@example.test',password:'Local integration fixture!2026'});assert.equal(login.response.status,200);cookie=(login.response.headers.get('set-cookie')||'').split(';')[0];
  });
  await t.test('publication task creation and frozen execution fields require the server-only path',async()=>{
    const data={title:'Fixture publication',type:'publish',status:'ready',snapshot:{title:'Frozen title',body:'Frozen content'},variantId:'fixture-variant',accountId:'fixture-account',action:'draft'};
    const blocked=await invoke('POST','records/tasks',{data,allowPublicationMutation:true});assert.equal(blocked.response.status,403);assert.equal(blocked.body.code,'publication_prepare_required');
    const actor=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}}));
    const task=await createRecord('tasks',data,actor,{allowPublicationMutation:true});assert.equal(task.data._publicationTrusted,true);
    const ownerArchive=await invoke('DELETE',`records/tasks/${task.id}?revision=1`);assert.equal(ownerArchive.response.status,403);assert.equal(ownerArchive.body.code,'publication_action_required');
    const reporter=await invoke('POST','agents',{name:'Publication task reporter fixture',scopes:['tasks:read','tasks:write']});
    const agentArchive=await invoke('DELETE',`records/tasks/${task.id}?revision=1`,undefined,{authorization:'Bearer '+reporter.body.item.token});assert.equal(agentArchive.response.status,403);assert.equal(agentArchive.body.code,'publication_action_required');
    const note=await invoke('PATCH',`records/tasks/${task.id}`,{revision:1,data:{note:'Owner note'}});assert.equal(note.response.status,200);
    for(const patch of [{snapshot:{body:'Tampered'}},{status:'scheduled'},{accountId:'different-account'},{_publicationTrusted:false}]){
      const attempt=await invoke('PATCH',`records/tasks/${task.id}`,{revision:2,data:patch,allowPublicationMutation:true});assert.equal(attempt.response.status,403);assert.equal(attempt.body.code,'publication_task_immutable');
    }
    const running=await updateRecord('tasks',task.id,{status:'running'},2,actor,{allowPublicationMutation:true});assert.equal(running.data.status,'running');
    const rollback=await invoke('PATCH',`records/tasks/${task.id}`,{revision:3,data:{status:'ready'}});assert.equal(rollback.response.status,403);
  });
  await t.test('records survive closing and reopening the isolated database',async()=>{
    const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await (await state.readerEmbedded)?.close();state.readerEmbedded=undefined;
    const all=await invoke('GET','records/articles');assert.equal(all.response.status,200);assert.equal(all.body.items[0].id,articleId);assert.equal(all.body.items[0].revision,2);
    const reopened=(globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>}).readerEmbedded;await (await reopened)?.close();state.readerEmbedded=undefined;
  });
});
