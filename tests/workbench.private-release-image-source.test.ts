import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createDecipheriv,createHash,randomBytes,scryptSync} from 'node:crypto';
import {readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {parsePrivateReleaseImageSourceOptions,validatePrivateReleaseImageSourceInput,readPrivateReleaseImageSourceInput,privateReleaseImageSourcePlan,privateReleaseImageSourceFailureCode,type PrivateReleaseImageSourceResult} from '../scripts/private-release-image-source';
import {verifyPrivateReleaseSource,getPrivateReleaseSource,privateReleaseFingerprint} from '../src/lib/workbench/private-release-authority';
import {getVerifiedPrivateMigrationPacket} from '../src/lib/workbench/private-migration-packet';
import {readerContextFingerprint} from '../src/lib/workbench/private-migration-reader';

const hash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');
async function* bytes(value:Uint8Array){for(let offset=0;offset<value.length;offset+=1024)yield value.subarray(offset,offset+1024);}
test('image source default is a static plan and accepts no paths, password, environment or target options',async()=>{
  assert.deepEqual(parsePrivateReleaseImageSourceOptions([]),{generate:false});assert.deepEqual(parsePrivateReleaseImageSourceOptions(['--generate-fixture']),{generate:true});
  for(const args of [['--execute'],['--plan','--generate-fixture'],['--generate-fixture','--generate-fixture'],['--source=.env'],['--password=secret'],['--master=secret'],['--host=127.0.0.1'],['--output=var/private']])assert.throws(()=>parsePrivateReleaseImageSourceOptions(args));
  assert.equal(privateReleaseImageSourcePlan.environmentRead,false);assert.equal(privateReleaseImageSourcePlan.pgliteOpened,false);assert.equal(privateReleaseImageSourcePlan.resourcesStarted,false);
  const result=await promisify(execFile)(process.execPath,['--import','tsx','scripts/private-release-image-source.ts'],{cwd:process.cwd(),windowsHide:true,timeout:15000,env:{...process.env,LOCAL_PGLITE_PATH:'D:/PRIVATE-MUST-NOT-OPEN',DATABASE_URL:'postgres://PRIVATE-MUST-NOT-CONNECT',WB_MASTER_KEY:'PRIVATE-MUST-NOT-READ'}});assert.equal(JSON.parse(result.stdout).mode,'plan');assert.equal(result.stdout.includes('PRIVATE'),false);assert.equal(result.stderr,'');
});

test('generator stdin is bounded, plain JSON with exactly a fixture ID and master; failures are safe',async()=>{
  const good={fixtureId:'a'.repeat(24),masterKey:'fixture-only-'+randomBytes(32).toString('hex')};assert.deepEqual(validatePrivateReleaseImageSourceInput(good),good);assert.deepEqual(await readPrivateReleaseImageSourceInput(bytes(Buffer.from(JSON.stringify(good)))),good);
  for(const value of [{...good,password:'must-not-be-accepted'},{...good,fixtureId:'../../source'},{...good,fixtureId:'A'.repeat(24)},{...good,masterKey:'short'},{...good,masterKey:good.masterKey+'\n'},null,[],Object.defineProperty({fixtureId:good.fixtureId},'masterKey',{enumerable:true,get(){throw Error('getter must not run');}})])assert.throws(()=>validatePrivateReleaseImageSourceInput(value));
  await assert.rejects(readPrivateReleaseImageSourceInput(bytes(Buffer.alloc(131073))),error=>privateReleaseImageSourceFailureCode(error)==='fixture_input_limit');
  await assert.rejects(readPrivateReleaseImageSourceInput(bytes(Buffer.from('{"masterKey":"PRIVATE-MUST-NOT-LOG"'))),error=>privateReleaseImageSourceFailureCode(error)==='invalid_fixture_input');
  assert.equal(privateReleaseImageSourceFailureCode(new Error('PRIVATE postgres://secret')),'fixture_generation_failed');
});

test('one explicit fresh PGlite produces a closed authenticated zero-media final package and removes only its root',{timeout:60000},async()=>{
  const fixtureId=randomBytes(12).toString('hex'),master='synthetic-image-source-'+randomBytes(32).toString('hex'),prefix='reader-private-release-image-source-'+fixtureId+'-';assert.equal((await readdir(tmpdir())).filter(name=>name.startsWith(prefix)).length,0);
  const output=await new Promise<{code:number|null;stdout:string;stderr:string}>((done,reject)=>{
    const child=spawn(process.execPath,['--import','tsx','scripts/private-release-image-source.ts','--generate-fixture'],{cwd:process.cwd(),windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,NODE_ENV:'test',LOCAL_PGLITE_PATH:'D:/PRIVATE-MUST-NOT-OPEN',DATABASE_URL:'postgres://PRIVATE-MUST-NOT-CONNECT',WB_MASTER_KEY:'PRIVATE-MUST-NOT-READ'}});let stdout='',stderr='';const timer=setTimeout(()=>{child.kill();reject(Error('synthetic_generator_timeout'));},45000);child.stdout.on('data',value=>{stdout+=value;if(stdout.length>4*1024*1024){child.kill();reject(Error('synthetic_generator_output_limit'));}});child.stderr.on('data',value=>stderr+=value);child.once('error',reject);child.once('close',code=>{clearTimeout(timer);done({code,stdout,stderr});});child.stdin.end(JSON.stringify({fixtureId,masterKey:master}));
  });assert.equal(output.code,0,output.stderr);assert.equal(output.stderr,'');const result=JSON.parse(output.stdout) as PrivateReleaseImageSourceResult;
  assert.deepEqual(Object.keys(result).sort(),['baseline','expected','fixtureId','packageBase64','sourceReview']);assert.equal(result.fixtureId,fixtureId);assert.equal(result.expected.closed,true);assert.equal(result.expected.rootRemoved,true);assert.equal(result.expected.sourceTables,22);assert.equal(result.expected.sourceRows,26);assert.equal(result.expected.mediaFiles,0);assert.equal((await readdir(tmpdir())).filter(name=>name.startsWith(prefix)).length,0);
  for(const secret of [master,'PRIVATE_RELEASE_FIXTURE_BODY','PRIVATE_RELEASE_FIXTURE_KEY','PRIVATE_RELEASE_FIXTURE_HISTORY','fixture-token','Fixture-release-owner!2026'])assert.equal(output.stdout.includes(secret),false);
  const source=await verifyPrivateReleaseSource({source:bytes(Buffer.from(result.packageBase64,'base64')),masterKey:master,expected:result.sourceReview}),data=getVerifiedPrivateMigrationPacket(getPrivateReleaseSource(source).packet);
  assert.equal(data.schema.tables.length,22);assert.equal(data.media.summary.fileCount,0);assert.equal(data.media.summary.assetReferences,0);assert.equal(data.archive.plaintextSha256,result.sourceReview.plaintextSha256);assert.equal(data.context.ownerId,result.expected.ownerId);
  const rows=(name:string)=>{const table=data.tables.find(table=>table.name===name);assert.ok(table);return table.rows.map(row=>Object.fromEntries(table.columns.map((column,index)=>[column.name,row[index]])));};
  const owner=rows('wb_users')[0];assert.equal(owner.id,'release-fixture-owner');assert.equal(owner.email,'release-fixture@example.test');const [algorithm,n,r,p,salt,key]=owner.password_hash!.split(':');assert.equal(algorithm+':'+n+':'+r+':'+p,'scrypt:16384:8:1');assert.equal(scryptSync('Fixture-release-owner!2026',salt,32,{N:16384,r:8,p:1,maxmem:64*1024*1024}).toString('hex'),key);
  const agent=rows('wb_agents')[0];assert.equal(agent.id,result.expected.agentId);assert.equal(agent.token_hash,result.expected.agentTokenHash);assert.deepEqual(JSON.parse(agent.scopes!),result.expected.scopes);assert.equal(result.expected.scopes.length,16);assert.equal(result.expected.scopes.some(scope=>/publish|config|mcp/.test(scope)),false);assert.equal(rows('wb_sessions').length,1);
  const project=rows('wb_records').find(row=>row.id===result.expected.projectId)!;assert.equal(project.revision,'2');assert.equal(hash(JSON.parse(project.data!).body),result.expected.projectBodySha256);assert.equal(rows('wb_record_versions').length,2);assert.equal(rows('wb_idempotency').length,3);assert.equal(rows('wb_audit').length,3);assert.equal(rows('wb_reader_item_map')[0].legacy_item_id,'700');assert.equal(rows('wb_reader_item_map')[0].local_item_id,'1');
  const secret=rows('wb_record_secrets')[0];assert.equal(secret.record_id,result.expected.secretRecordId);const [,iv,tag,body]=secret.encrypted!.split('.'),decipher=createDecipheriv('aes-256-gcm',createHash('sha256').update(master).digest(),Buffer.from(iv,'base64url'));decipher.setAuthTag(Buffer.from(tag,'base64url'));const decoded=Buffer.concat([decipher.update(Buffer.from(body,'base64url')),decipher.final()]);try{assert.equal(hash(JSON.parse(decoded.toString('utf8')).apiKey),result.expected.secretValueSha256);}finally{decoded.fill(0);}
  assert.equal(result.expected.privateTables.length,13);for(const expected of result.expected.privateTables){const table=data.tables.find(table=>table.name===expected.name)!;assert.equal(table.receipt.rowCount,expected.rowCount);assert.equal(table.receipt.dataSha256,expected.dataSha256);}
  assert.equal(result.baseline.context.topics[0].id,'50');assert.equal(result.baseline.context.digests[0].id,'90');assert.equal(result.baseline.context.items[0].id,'700');assert.equal(result.baseline.verification.sha256,readerContextFingerprint(result.baseline.context));assert.match(privateReleaseFingerprint(result.sourceReview),/^[a-f0-9]{64}$/);
});
