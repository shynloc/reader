import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {armOwnerClaim,observeOwnerClaim} from '../scripts/arm-owner-claim.mjs';
import {query,withTransaction} from '../src/lib/db';
import {createAgent,getCurrentUser,loginOwner,registrationStatus,requireActor,setupOwner} from '../src/lib/workbench/auth';

mkdirSync(join(process.cwd(),'qa'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'qa','owner-claim-test-'));
after(async()=>{const shared=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(shared.readerEmbedded)await(await shared.readerEmbedded).close();});
const origin='https://owner-claim.invalid';
let fixtureIp='192.0.2.1';
const request=(cookie='')=>new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin,'x-forwarded-for':fixtureIp,...(cookie?{cookie}:{})}});
const code=()=>randomBytes(32).toString('base64url');
const claimDigest=(value:string)=>createHash('sha256').update('reader-owner-claim-v1\0').update(value).digest('hex');

test('private owner claim preserves identity and data, revokes old sessions, and can be used only once',async()=>{
 const initial=await setupOwner(request(),{email:'old@example.invalid',name:'Old owner',password:'old password for fixture'});
 const oldCookie=initial.cookie.split(';')[0],owner=await requireActor(new Request(origin,{headers:{cookie:oldCookie}}));
 const agent=await createAgent(owner,{name:'Fixture agent',scopes:['articles:read']});
 await query("INSERT INTO wb_records(id,kind,data) VALUES($1,'projects',$2::jsonb)",['claim-project',JSON.stringify({title:'Preserve fixture'})]);
 const token=code();
 const racingLogin=loginOwner(request(),{email:'old@example.invalid',password:'old password for fixture'}).catch(()=>null);
 await withTransaction(async client=>{
   const adapter={query:async(sql:string,params?:unknown[])=>{
     if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK')return {rows:[],rowCount:0};
     if(sql.includes('FROM pg_database WHERE datname=current_database()'))return {rows:[{oid:'42'}]};
     if(sql.includes('FROM pg_control_system()'))return {rows:[{id:'12345'}]};
     return client.query(sql,params);
   }};
   await armOwnerClaim(adapter,{ownerId:initial.user.id,databaseOid:'42',systemIdentifier:'12345',code:token});
 });
 await withTransaction(async client=>{
   const adapter={query:async(sql:string,params?:unknown[])=>{
     if(['BEGIN READ ONLY','COMMIT','ROLLBACK'].includes(sql))return {rows:[],rowCount:0};
     if(sql.includes('FROM pg_database WHERE datname=current_database()'))return {rows:[{oid:'42'}]};
     if(sql.includes('FROM pg_control_system()'))return {rows:[{id:'12345'}]};
     return client.query(sql,params);
   }};
   assert.equal((await observeOwnerClaim(adapter,{ownerId:initial.user.id,databaseOid:'42',systemIdentifier:'12345',code:token})).pendingMatches,true);
   assert.equal((await observeOwnerClaim(adapter,{ownerId:initial.user.id,databaseOid:'42',systemIdentifier:'12345',code:code()})).pendingMatches,false);
   await assert.rejects(()=>observeOwnerClaim(adapter,{ownerId:initial.user.id,databaseOid:'999',systemIdentifier:'12345',code:token}),{message:'database_identity_mismatch'});
 });
 const raced=await racingLogin;if(raced)assert.equal(await getCurrentUser(new Request(origin,{headers:{cookie:raced.cookie.split(';')[0]}})),null);
 assert.deepEqual(await registrationStatus(),{initialized:true,claimRequired:true,setupCodeRequired:false});
 assert.equal(await getCurrentUser(new Request(origin,{headers:{cookie:oldCookie}})),null);
 await assert.rejects(()=>loginOwner(request(),{email:'old@example.invalid',password:'old password for fixture'}),{code:'invalid_credentials'});
 await assert.rejects(()=>setupOwner(request(),{email:'new@example.invalid',name:'New owner',password:'new password for fixture',setupCode:code()}),{code:'invalid_setup_code'});
 const candidates=await Promise.allSettled([
   setupOwner(request(),{email:'new@example.invalid',name:'New owner',password:'new password for fixture',setupCode:token}),
   setupOwner(request(),{email:'other@example.invalid',name:'Other owner',password:'new password for fixture',setupCode:token})
 ]);
 const winners=candidates.filter((value):value is PromiseFulfilledResult<Awaited<ReturnType<typeof setupOwner>>>=>value.status==='fulfilled');
 const failures=candidates.filter((value):value is PromiseRejectedResult=>value.status==='rejected');
 assert.equal(winners.length,1);assert.equal(failures.length,1);assert.equal(failures[0].reason.code,'already_initialized');
 const registered=winners[0].value;
 assert.equal(registered.user.id,initial.user.id);
 assert.equal((await query("SELECT data->>'title' AS title FROM wb_records WHERE id='claim-project'")).rows[0].title,'Preserve fixture');
 assert.equal((await query('SELECT id FROM wb_agents WHERE id=$1',[agent.id])).rows[0].id,agent.id);
 assert.equal((await query("SELECT count(*)::int AS n FROM wb_audit WHERE action IN ('owner.reclaim_armed','owner.reclaimed')")).rows[0].n,2);
 assert.equal((await loginOwner(request(),{email:registered.user.email,password:'new password for fixture'})).user.id,initial.user.id);
 await assert.rejects(()=>setupOwner(request(),{email:'other@example.invalid',name:'Other',password:'another fixture password',setupCode:token}),{code:'already_initialized'});
});

test('production first registration rejects a missing or invalid high entropy setup code',async()=>{
 fixtureIp='192.0.2.2';
 await query('DELETE FROM wb_sessions');await query('DELETE FROM wb_users');
 const original=process.env.NODE_ENV,prior=process.env.WB_OWNER_SETUP_CODE_SHA256,token=code(),body={email:'first@example.invalid',name:'First',password:'first fixture password'};
 try{
   Object.assign(process.env,{NODE_ENV:'production'});delete process.env.WB_OWNER_SETUP_CODE_SHA256;
   await assert.rejects(()=>setupOwner(request(),body),{code:'setup_unavailable'});
   process.env.WB_OWNER_SETUP_CODE_SHA256=claimDigest(token);
   await assert.rejects(()=>setupOwner(request(),{...body,setupCode:code()}),{code:'invalid_setup_code'});
   assert.equal((await setupOwner(request(),{...body,setupCode:token})).user.email,body.email);
 }finally{if(original===undefined)Reflect.deleteProperty(process.env,'NODE_ENV');else Object.assign(process.env,{NODE_ENV:original});if(prior===undefined)delete process.env.WB_OWNER_SETUP_CODE_SHA256;else process.env.WB_OWNER_SETUP_CODE_SHA256=prior;}
});
