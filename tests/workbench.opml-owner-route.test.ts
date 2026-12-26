import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {POST} from '../src/app/api/workbench/[...path]/route';
import {createAgent,requireActor,setupOwner} from '../src/lib/workbench/auth';
import {query} from '../src/lib/db';
mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-opml-owner-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177'});
test('source creates check optional expected owner and retry the same receipt',async()=>{
 const origin='http://127.0.0.1:4177',setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'opml-owner@example.test',name:'Fixture',password:'Only fixture password 2026!'}),cookie=setup.cookie.split(';')[0],owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}}));
 const agent=await createAgent(owner,{name:'Fixture agent',scopes:['sources:write']});const data={name:'Fixture',url:'https://example.test/feed',readingTopic:'Test',enabled:false,type:'rss',status:'pending',lastSyncedAt:null,lastError:null},key='11111111-1111-1111-1111-111111111111';
 const send=(headers:Record<string,string>)=>POST(new Request(origin+'/api/workbench/records/sources',{method:'POST',headers:{'content-type':'application/json','idempotency-key':key,...headers},body:JSON.stringify({data})}),{params:Promise.resolve({path:['records','sources']})});
 try{
 const mismatch=await send({cookie,origin,'x-workbench-expected-owner':'different-owner'});assert.equal(mismatch.status,409);assert.equal((await mismatch.json()).code,'expected_owner_mismatch');
 const foreign=await send({authorization:'Bearer '+agent.token,'x-workbench-expected-owner':owner.id});assert.equal(foreign.status,409);assert.equal(Number((await query("SELECT COUNT(*) AS count FROM wb_records WHERE kind='sources'")).rows[0].count),0);
 const headers={cookie,origin,'x-workbench-expected-owner':owner.id},created=await send(headers),repeat=await send(headers);assert.equal(created.status,201);assert.equal(repeat.status,201);assert.equal((await repeat.json()).item.id,(await created.json()).item.id);assert.equal(Number((await query("SELECT COUNT(*) AS count FROM wb_records WHERE kind='sources'")).rows[0].count),1);
 }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
