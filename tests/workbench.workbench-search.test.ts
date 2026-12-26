import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {query} from '../src/lib/db';
import {createRecord,deleteRecord} from '../src/lib/workbench/records';
import {searchWorkbench} from '../src/lib/workbench/workbench-search';
import {recordKinds,type Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-record-search-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const owner:Actor={id:'record-search-owner',name:'Search owner fixture',type:'owner',scopes:['*']},reader:Actor={id:'record-search-agent',name:'Search reader fixture',type:'agent',scopes:['articles:read']};
const secret='not-a-real-key-search-fixture-2026';
const searchableKinds=recordKinds.filter(kind=>kind!=='publicationBatches');
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});

test('workbench search is permission filtered, literal, paginated and independent of client loaded data',async(t)=>{
  const fixtures:Record<string,any>={},common='Needle search fixture';
  await t.test('all business kinds are stored as real isolated fixture records',async()=>{
    fixtures.accounts=await createRecord('accounts',{name:common,platform:'x'},owner);
    fixtures.projects=await createRecord('projects',{title:common,status:'draft'},owner);
    for(const kind of searchableKinds){if(fixtures[kind])continue;const data:Record<string,unknown>=kind==='formatPresets'?{name:common,platform:'wechat',theme:'editorial',typography:null}:{title:common,name:common};if(kind==='sources')data.url='https://example.test/feed';if(kind==='variants')Object.assign(data,{projectId:fixtures.projects.id,platform:'x_post'});if(kind==='metrics')data.accountId=fixtures.accounts.id;if(kind==='models')Object.assign(data,{apiKey:secret,headers:{Authorization:'Bearer '+secret},baseUrl:'https://example.test/v1'});fixtures[kind]=await createRecord(kind,data,owner);}
    fixtures.archived=await createRecord('articles',{title:common+' archived',status:'archived'},owner);
    const result=await searchWorkbench(owner,{q:common,limit:100});assert.equal(result.total,searchableKinds.length+1);assert.equal(result.items.length,result.total);assert.deepEqual(new Set(result.items.map(row=>row.kind)),new Set(searchableKinds));
  });
  await t.test('Agents receive only readable kinds and filtered totals',async()=>{
    const result=await searchWorkbench(reader,{q:common});assert.equal(result.total,2);assert.equal(result.items.every(item=>item.kind==='articles'),true);await assert.rejects(()=>searchWorkbench(reader,{q:common,kind:'models'}),(error:any)=>error.status===403);
    const writer={...reader,scopes:['articles:write','publish:read']};await assert.rejects(()=>searchWorkbench(writer,{q:common}),(error:any)=>error.status===403);await assert.rejects(()=>searchWorkbench(writer,{q:common,kind:'tasks'}),(error:any)=>error.status===403);
    const multi=await searchWorkbench({...reader,scopes:['articles:read','metrics:read']},{q:common});assert.equal(multi.total,3);assert.equal(multi.items.every(item=>['articles','metrics'].includes(item.kind)),true);
    const wildcard=await searchWorkbench({...reader,scopes:['*']},{q:common,limit:100});assert.equal(wildcard.total,searchableKinds.length+1);
  });
  await t.test('offset pagination has stable order, exact totals and an honest empty final page',async()=>{
    const all=await searchWorkbench(owner,{q:common,limit:100}),ids:string[]=[];let offset=0;for(let page=0;page<10;page++){const result=await searchWorkbench(owner,{q:common,limit:3,offset});assert.equal(result.total,all.total);ids.push(...result.items.map(item=>item.id));if(result.nextOffset===null)break;offset=result.nextOffset;}
    assert.deepEqual(ids,all.items.map(item=>item.id));assert.equal(new Set(ids).size,ids.length);const empty=await searchWorkbench(owner,{q:common,offset:1000});assert.equal(empty.total,all.total);assert.deepEqual(empty.items,[]);assert.equal(empty.nextOffset,null);
    const restricted=await searchWorkbench(owner,{q:common,kind:'variants'});assert.equal(restricted.total,1);assert.equal(restricted.items[0].id,fixtures.variants.id);
  });
  await t.test('percent, underscore, backslash and nested scalar text are searched literally',async()=>{
    const path=await createRecord('articles',{title:'Path fixture C:\\reports\\100%_done',nested:{value:'嵌套 真实内容',array:['separate nested value']}},owner);await createRecord('articles',{title:'Path fixture C:XXreportsXX100ANYdone'},owner);
    for(const q of ['%','_','\\','100%_done','C:\\reports\\100%_done','嵌套 真实内容','separate nested value']){const result=await searchWorkbench(owner,{q,kind:'articles'});assert.equal(result.total,1,q);assert.equal(result.items[0].id,path.id);}
    assert.equal((await searchWorkbench(owner,{q:"' OR true --"})).total,0);assert.equal((await searchWorkbench(owner,{q:'needle SEARCH FIXTURE'})).total,searchableKinds.length+1);
  });
  await t.test('credential blobs and raw keys are never searched, decrypted or serialized',async()=>{
    const stored=(await query('SELECT encrypted FROM wb_record_secrets WHERE record_id=$1',[fixtures.models.id])).rows[0];assert.ok(stored.encrypted.startsWith('v1.'));const key=process.env.WB_MASTER_KEY;delete process.env.WB_MASTER_KEY;
    try{assert.equal((await searchWorkbench(owner,{q:secret})).total,0);assert.equal((await searchWorkbench(owner,{q:stored.encrypted})).total,0);const found=await searchWorkbench(owner,{q:common,kind:'models'});assert.deepEqual(found.items[0].secretsConfigured,['apiKey','headers.Authorization']);const serialized=JSON.stringify(found);assert.equal(serialized.includes(secret),false);assert.equal(serialized.includes(stored.encrypted),false);assert.equal(serialized.includes('encrypted'),false);}finally{process.env.WB_MASTER_KEY=key;}
  });
  await t.test('removed rows and unknown database kinds are excluded while archived business content is discoverable',async()=>{
    const deleted=await createRecord('articles',{title:'Deleted-only fixture'},owner);await deleteRecord('articles',deleted.id,deleted.revision,owner);assert.equal((await searchWorkbench(owner,{q:'Deleted-only fixture'})).total,0);
    await query("INSERT INTO wb_records(id,kind,data) VALUES('unknown-fixture','future-unknown-kind',$1::jsonb)",[JSON.stringify({title:'Unknown-kind-only fixture'})]);assert.equal((await searchWorkbench(owner,{q:'Unknown-kind-only fixture'})).total,0);
    const archived=await searchWorkbench(owner,{q:'archived',kind:'articles'});assert.equal(archived.total,1);assert.equal(archived.items[0].data.status,'archived');
  });
  await t.test('query and pagination validation reject malformed or excessive parameters',async()=>{
    for(const input of [{q:''},{q:' '.repeat(20)},{q:'a'.repeat(201)},{q:'bad\u0000query'},{q:4},{q:'x',kind:'unknown'},{q:'x',kind:['articles']},{q:'x',limit:0},{q:'x',limit:101},{q:'x',limit:1.2},{q:'x',limit:'2x'},{q:'x',offset:-1},{q:'x',offset:1000001},{q:'x',offset:'1.5'}])await assert.rejects(()=>searchWorkbench(owner,input),(error:any)=>error.status===400);
    const valid=await searchWorkbench(owner,{q:common,limit:'2',offset:'1'});assert.equal(valid.items.length,2);assert.equal(valid.nextOffset,3);
  });
  await t.test('records beyond a 20k client load cap remain queryable with server pagination',async()=>{
    await query("INSERT INTO wb_records(id,kind,data,created_at,updated_at) SELECT 'large-scope-'||lpad(n::text,5,'0'),'articles',jsonb_build_object('title','Large-scope fixture '||n),'2026-01-01'::timestamptz,'2026-01-01'::timestamptz FROM generate_series(1,20025) n");
    const last=await searchWorkbench(owner,{q:'Large-scope fixture',kind:'articles',limit:30,offset:20000});assert.equal(last.total,20025);assert.equal(last.items.length,25);assert.equal(last.items[0].id,'large-scope-20001');assert.equal(last.items.at(-1)?.id,'large-scope-20025');assert.equal(last.nextOffset,null);
    const direct=await searchWorkbench(reader,{q:'large-scope-20025'});assert.equal(direct.total,1);assert.equal(direct.items[0].id,'large-scope-20025');
  });
});
