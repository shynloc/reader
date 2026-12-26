import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {PATCH} from '../src/app/api/workbench/[...path]/route';
import {requireActor,setupOwner} from '../src/lib/workbench/auth';
import {createRecord,getRecord} from '../src/lib/workbench/records';
mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-article-owner-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177'});
test('article editing checks expected owner and revision while preserving untouched fields',async()=>{
 const origin='http://127.0.0.1:4177',setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'article-owner@example.test',name:'Fixture',password:'Only fixture password 2026!'}),cookie=setup.cookie.split(';')[0],actor=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}}));
 try{const item=await createRecord('articles',{title:'Before',read:true,starred:true,source:'Fixture',content:'Source text',origin:'owner'},actor),send=(owner:string,revision:number,title:string)=>PATCH(new Request(origin+'/api/workbench/records/articles/'+item.id,{method:'PATCH',headers:{cookie,origin,'content-type':'application/json','x-workbench-expected-owner':owner},body:JSON.stringify({revision,data:{title}})}),{params:Promise.resolve({path:['records','articles',item.id]})});
  const wrong=await send('wrong-owner',item.revision,'Wrong');assert.equal(wrong.status,409);assert.equal((await wrong.json()).code,'expected_owner_mismatch');assert.equal((await getRecord('articles',item.id,actor)).data.title,'Before');
  const changed=await send(actor.id,item.revision,'After');assert.equal(changed.status,200);const saved=(await changed.json()).item;assert.equal(saved.data.title,'After');assert.equal(saved.data.content,'Source text');assert.equal(saved.data.starred,true);assert.equal(saved.data.read,true);assert.equal(saved.data.origin,'owner');
  const stale=await send(actor.id,item.revision,'Stale');assert.equal(stale.status,409);assert.equal((await getRecord('articles',item.id,actor)).data.title,'After');
 }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
