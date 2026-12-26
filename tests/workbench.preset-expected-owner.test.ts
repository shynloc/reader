import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {POST,PATCH} from '../src/app/api/workbench/[...path]/route';
import {POST as uploadAsset} from '../src/app/api/workbench/assets/route';
import {createAgent,requireActor,setupOwner} from '../src/lib/workbench/auth';
import {createRecord,getRecord} from '../src/lib/workbench/records';
import {query} from '../src/lib/db';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-preset-owner-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177'});
test('preset POST checks the expected owner against this request’s authenticated actor before writing',async()=>{
  const origin='http://127.0.0.1:4177',setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'preset-owner@example.test',name:'Fixture',password:'Only fixture password 2026!'}),cookie=setup.cookie.split(';')[0],owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}}));
  const agent=await createAgent(owner,{name:'Other identity fixture',scopes:['formatPresets:write','variants:write','assets:write']});
  const data={name:'Fixture',platform:'wechat',theme:'klein',typography:null},body=JSON.stringify({data}),key='11111111-1111-1111-1111-111111111111';
  async function invoke(headers:Record<string,string>){return POST(new Request(origin+'/api/workbench/records/formatPresets',{method:'POST',headers:{'content-type':'application/json',...headers},body}),{params:Promise.resolve({path:['records','formatPresets']})});}
  async function review(headers:Record<string,string>,payload:Record<string,unknown>){return POST(new Request(origin+'/api/workbench/preset-create-review',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(payload)}),{params:Promise.resolve({path:['preset-create-review']})});}
  try{
    const changed=await invoke({authorization:'Bearer '+agent.token,'idempotency-key':key,'x-workbench-expected-owner':owner.id});assert.equal(changed.status,409);assert.equal((await changed.json()).code,'expected_owner_mismatch');
    assert.equal(Number((await query("SELECT COUNT(*) AS count FROM wb_records WHERE kind='formatPresets'")).rows[0].count),0);assert.equal((await query('SELECT key FROM wb_idempotency WHERE key=$1',[key])).rows.length,0);
    const right=await invoke({cookie,origin,'idempotency-key':key,'x-workbench-expected-owner':owner.id});assert.equal(right.status,201);const first=await right.json();
    const repeat=await invoke({cookie,origin,'idempotency-key':key,'x-workbench-expected-owner':owner.id});assert.equal((await repeat.json()).item.id,first.item.id);
    const foreignReview=await review({authorization:'Bearer '+agent.token,'x-workbench-expected-owner':owner.id},{key,data});assert.equal(foreignReview.status,409);assert.equal((await foreignReview.json()).code,'expected_owner_mismatch');
    const headers={cookie,origin,'x-workbench-expected-owner':owner.id},matching=await review(headers,{key,data});assert.equal(matching.status,200);const matched=await matching.json();assert.equal(matched.receipt,'matching');assert.equal(matched.receiptId,first.item.id);assert.equal(matched.matchCount,1);assert.equal(matched.matches[0].id,first.item.id);
    const conflict=await review(headers,{key,data:{...data,theme:'ember'}});assert.equal((await conflict.json()).receipt,'conflict');
    const absent=await review(headers,{key:'22222222-2222-2222-2222-222222222222',data:{...data,theme:['invalid']}});assert.equal((await absent.json()).receipt,'absent');
    assert.equal(Number((await query("SELECT COUNT(*) AS count FROM wb_records WHERE kind='formatPresets'")).rows[0].count),1);
    const compatible=await invoke({authorization:'Bearer '+agent.token,'idempotency-key':'preset-agent-compatibility'});assert.equal(compatible.status,201);
    const project=await createRecord('projects',{title:'Owner binding fixture'},owner),variant=await createRecord('variants',{projectId:project.id,platform:'x_article',title:'Fixture',body:'Original'},owner);
    const rejectedAsset=await uploadAsset(new Request(origin+'/api/workbench/assets',{method:'POST',headers:{authorization:'Bearer '+agent.token,'content-type':'image/png','x-workbench-expected-owner':owner.id},body:new Uint8Array([1,2,3])}));assert.equal(rejectedAsset.status,409);assert.equal((await rejectedAsset.json()).code,'expected_owner_mismatch');
    const rejectedVariant=await PATCH(new Request(origin+'/api/workbench/records/variants/'+variant.id,{method:'PATCH',headers:{authorization:'Bearer '+agent.token,'content-type':'application/json','x-workbench-expected-owner':owner.id},body:JSON.stringify({revision:variant.revision,data:{body:'Changed'}})}),{params:Promise.resolve({path:['records','variants',variant.id]})});assert.equal(rejectedVariant.status,409);assert.equal((await rejectedVariant.json()).code,'expected_owner_mismatch');assert.equal((await getRecord('variants',variant.id,owner)).data.body,'Original');
  }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
