import {test,mock} from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv,createHash,randomBytes} from 'node:crypto';
import {mkdtemp,realpath,writeFile,rm,link,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {formalImageIdentity,formalSnapshotModules,parseFormalRuntimeOptions,parseFormalRuntimeCandidateEvidence,loadFormalRuntimeCandidateEvidence,formalCandidateEvidencePath,formalFixtureNames,assertFormalImage,assertFormalOwnedContainer,formalContainerArguments,formalContainerInspectionFormat,formalRuntimeFailureCode,verifyFormalSnapshotArchive,verifyFormalSourceSnapshot} from '../scripts/verify-formal-image-runtime.mjs';
import {createSourceSnapshotArchiveWriter} from '../src/lib/workbench/source-snapshot-archive';

const hash=(value:Uint8Array|string)=>createHash('sha256').update(value).digest('hex');
const revision='e'.repeat(40),buildFixture='a'.repeat(24),image='sha256:'+'c'.repeat(64),config='sha256:'+'d'.repeat(64);
function evidence():Record<string,any>{
  const paths=['Dockerfile','package-lock.json',...formalSnapshotModules];
  const files=paths.map((path,index)=>({mode:'100644',type:'blob',oid:(index+1).toString(16).padStart(40,'0'),path,bytes:12,sha256:hash('fixture source '+path)}));
  const sourceSha=hash(JSON.stringify(files));
  return {fixtureId:buildFixture,sourceCommit:revision,dockerContext:'desktop-linux',tag:'reader-formal-checkpoint:'+revision.slice(0,12)+'-'+buildFixture,
    productionContacted:false,productionDataUsed:false,productionDomainSwitched:false,platformWrites:0,push:false,
    success:true,formalDockerImageBuilt:true,finalImageStaticVerified:true,formalDockerImageVerified:false,cleanupSucceeded:true,sourceUnchangedAfterBuild:true,formalBuildExitCode:0,candidateImageRetained:true,cleanupFailureCodes:[],
    boundaries:{localContainersUnchanged:true,oldLocalTagUnchanged:true,globalContextUnchanged:true},
    source:{files,fileCount:files.length,canonicalSha256:sourceSha,lockSha256:files[1].sha256,dockerfileSha256:files[0].sha256},
    image:{id:image,manifestDigest:image,configDigest:config,os:'linux',arch:'amd64',user:'nextjs',labels:{'org.opencontainers.image.revision':revision,'uk.co.jintao.reader.formal.fixture':buildFixture,'uk.co.jintao.reader.source-context-sha256':sourceSha}},
    finalImageStatic:{platform:'linux',arch:'x64',uid:100,gid:101,buildId:'fixture-new-image-001',sharpNative:true,requiredArtifacts:true,forbidden:0,mediaOwner:{uid:100,gid:101,empty:true}}};
}
const clone=<T>(value:T):T=>structuredClone(value);
async function temporary(run:(root:string)=>Promise<void>){const root=await realpath(await mkdtemp(join(tmpdir(),'reader-formal-candidate-test-')));try{await run(root);}finally{await rm(root,{recursive:true,force:false});}}

test('candidate option is explicit, local JSON only and mutually exclusive with the historical f2 ID',async()=>temporary(async root=>{
  const file=join(root,'candidate.json');
  assert.equal(parseFormalRuntimeOptions(['--execute','--candidate-evidence='+file]).candidateEvidence,file);
  assert.equal(parseFormalRuntimeOptions(['--plan','--candidate-evidence='+file,'--port=5590']).port,5590);
  for(const args of [['--execute','--image='+formalImageIdentity.id,'--candidate-evidence='+file],['--candidate-evidence='+file,'--candidate-evidence='+file],['--image='+formalImageIdentity.id,'--image='+formalImageIdentity.id],['--port=5589','--port=5590'],['--candidate-evidence=relative.json'],['--candidate-evidence=https://example.invalid/evidence.json'],['--tag=reader:latest'],['--host=tcp://production'],['--revision='+revision],['--master-key=private'],['--docker-options=anything']])assert.throws(()=>parseFormalRuntimeOptions(args));
  for(const path of [join(root,'.env.json'),join(root,'fixture.token'),join(root,'credentials.json'),'\\\\server\\private\\evidence.json',root+'/../candidate.json',file+'\n'])assert.throws(()=>formalCandidateEvidencePath(path));
}));

test('candidate identity comes only from consistent completed build evidence, never a tag',()=>{
  const value=evidence(),identity=parseFormalRuntimeCandidateEvidence(value);
  assert.equal(identity.id,image);assert.equal(identity.commit,revision);assert.equal(identity.buildFixture,buildFixture);assert.equal(identity.buildId,value.finalImageStatic.buildId);assert.equal(identity.sourceSha,value.source.canonicalSha256);
  assert.deepEqual(identity.snapshotModules.map((item:{path:string})=>item.path),formalSnapshotModules);assert.equal(Object.isFrozen(identity),true);
  assert.equal(assertFormalImage(value.image,identity),true);
  const classic=evidence();classic.image.id=config;assert.equal(parseFormalRuntimeCandidateEvidence(classic).id,config);
  for(const change of [
    (v:Record<string,any>)=>{v.success=false;},(v:Record<string,any>)=>{v.cleanupSucceeded=false;},(v:Record<string,any>)=>{v.cleanupFailureCodes=['failure'];},(v:Record<string,any>)=>{v.finalImageStaticVerified=false;},(v:Record<string,any>)=>{v.formalBuildExitCode=1;},
    (v:Record<string,any>)=>{v.productionContacted=true;},(v:Record<string,any>)=>{v.platformWrites=1;},(v:Record<string,any>)=>{v.push=true;},(v:Record<string,any>)=>{v.dockerContext='default';},(v:Record<string,any>)=>{v.formalDockerImageVerified=true;},(v:Record<string,any>)=>{v.boundaries.localContainersUnchanged=false;},
    (v:Record<string,any>)=>{v.sourceCommit='HEAD';},(v:Record<string,any>)=>{v.fixtureId='production';},(v:Record<string,any>)=>{v.image.id='reader:latest';},(v:Record<string,any>)=>{v.image.configDigest=image;v.image.id='sha256:'+'f'.repeat(64);},(v:Record<string,any>)=>{v.image.user='1000';},
    (v:Record<string,any>)=>{v.image.labels['org.opencontainers.image.revision']='f'.repeat(40);},(v:Record<string,any>)=>{v.image.labels['uk.co.jintao.reader.formal.fixture']='f'.repeat(24);},(v:Record<string,any>)=>{v.image.labels['uk.co.jintao.reader.source-context-sha256']='f'.repeat(64);},
    (v:Record<string,any>)=>{v.finalImageStatic.buildId='../../../private';},(v:Record<string,any>)=>{v.finalImageStatic.uid=1000;},(v:Record<string,any>)=>{v.finalImageStatic.forbidden=1;},(v:Record<string,any>)=>{v.finalImageStatic.sharpNative=false;},(v:Record<string,any>)=>{v.finalImageStatic.mediaOwner.empty=false;},
  ]){const changed=clone(value);change(changed);assert.throws(()=>parseFormalRuntimeCandidateEvidence(changed));}
});

test('source hash, regular Git manifest, lock, Dockerfile and snapshot module coverage cannot be substituted',()=>{
  const value=evidence();
  for(const change of [(v:Record<string,any>)=>{v.source.files[0].sha256='f'.repeat(64);},(v:Record<string,any>)=>{v.source.lockSha256='f'.repeat(64);},(v:Record<string,any>)=>{v.source.dockerfileSha256='f'.repeat(64);},(v:Record<string,any>)=>{v.source.fileCount++;}]){const changed=clone(value);change(changed);assert.throws(()=>parseFormalRuntimeCandidateEvidence(changed));}
  for(const change of [(v:Record<string,any>)=>{v.source.files[2].path='var/private.json';},(v:Record<string,any>)=>{v.source.files[2].path='.env';},(v:Record<string,any>)=>{v.source.files[2].path='../private';},(v:Record<string,any>)=>{v.source.files[2].mode='120000';},(v:Record<string,any>)=>{v.source.files[2].bytes=32*1024*1024+1;},(v:Record<string,any>)=>{v.source.files.pop();v.source.fileCount--;},(v:Record<string,any>)=>{v.source.files[3].path=v.source.files[2].path.toUpperCase();}]){
    const changed=clone(value);change(changed);changed.source.canonicalSha256=hash(JSON.stringify(changed.source.files));changed.image.labels['uk.co.jintao.reader.source-context-sha256']=changed.source.canonicalSha256;assert.throws(()=>parseFormalRuntimeCandidateEvidence(changed));
  }
});

test('regular bounded evidence read and plan output expose only the validated identity with no Docker connection',async()=>temporary(async root=>{
  const file=join(root,'candidate.json'),value=evidence();value.unused='PRIVATE-DO-NOT-LOG';await writeFile(file,JSON.stringify(value),{flag:'wx',mode:0o600});
  const identity=await loadFormalRuntimeCandidateEvidence(file);assert.match(identity.evidenceSha256,/^[a-f0-9]{64}$/);assert.equal(JSON.stringify(identity).includes(value.unused),false);
  const result=await promisify(execFile)(process.execPath,['scripts/verify-formal-image-runtime.mjs','--plan','--candidate-evidence='+file],{cwd:process.cwd(),timeout:15000,windowsHide:true,env:{...process.env,DOCKER_HOST:'tcp://must-not-connect.invalid:2375',WB_MASTER_KEY:'PRIVATE-MUST-NOT-INHERIT'}});
  const plan=JSON.parse(result.stdout);assert.equal(plan.image,image);assert.equal(plan.ownerSnapshotRequired,true);assert.equal(plan.resourcesStarted,false);assert.equal(plan.productionContacted,false);assert.equal(result.stderr,'');assert.equal(result.stdout.includes('PRIVATE'),false);
  const alias=join(root,'alias.json');await link(file,alias);await assert.rejects(loadFormalRuntimeCandidateEvidence(file));await rm(alias);
  const directory=join(root,'directory.json');await mkdir(directory);await assert.rejects(loadFormalRuntimeCandidateEvidence(directory));
  const invalid=join(root,'invalid.json');await writeFile(invalid,'{"private":"PRIVATE-DO-NOT-LOG"');await assert.rejects(loadFormalRuntimeCandidateEvidence(invalid),error=>formalRuntimeFailureCode(error)==='candidate_evidence_json');
  const oversized=join(root,'oversized.json');await writeFile(oversized,Buffer.alloc(8388609));await assert.rejects(loadFormalRuntimeCandidateEvidence(oversized),error=>formalRuntimeFailureCode(error)==='candidate_evidence_bounded_regular_file');
}));

test('candidate image guard is threaded through creation and cleanup with unchanged isolation and Docker29 health compatibility',()=>{
  const identity=parseFormalRuntimeCandidateEvidence(evidence()),id='b'.repeat(24),names=formalFixtureNames(id),pg='sha256:'+'f'.repeat(64);
  const own={name:'/'+names.web,image,labels:{'uk.co.jintao.reader.formal-runtime-fixture':id},user:'nextjs',network:names.network,mounts:[{Type:'volume',Name:names.mediaVolume,Destination:'/app/var/media',RW:true}]};
  assert.equal(assertFormalOwnedContainer(names,names.web,own,pg,identity),true);assert.throws(()=>assertFormalOwnedContainer(names,names.web,own,pg));
  for(const patch of [{image:formalImageIdentity.id},{name:'/reader-web-1'},{mounts:[{Type:'bind',Name:names.mediaVolume,Destination:'/app/var/media',RW:true}]},{labels:{}}])assert.throws(()=>assertFormalOwnedContainer(names,names.web,{...own,...patch},pg,identity));
  for(const kind of ['web','migrate']){const args=formalContainerArguments(names,kind,image,'C:/own/fixture.env',5589,identity);assert.ok(args.includes(image));assert.ok(args.includes('--pull=never'));assert.equal(args.includes('--user'),false);assert.equal(args.some((value:string)=>value.includes('type=bind')),false);assert.equal(args[args.indexOf('--memory')+1],args[args.indexOf('--memory-swap')+1]);assert.equal(args[args.indexOf('--cpu-quota')+1],'65000');assert.throws(()=>formalContainerArguments(names,kind,formalImageIdentity.id,'C:/own/fixture.env',5589,identity));}
  assert.match(formalContainerInspectionFormat,/with index \.State "Health"/);assert.equal(formalContainerInspectionFormat.includes('json .Config.Env'),false);
});

const master='fixture-only-master-'+randomBytes(32).toString('hex');
async function snapshotFixture(mutate?:(frames:Record<string,any>[])=>void,secretValue='PRIVATE-FIXTURE-SECRET'){
  const state={identity:{email:'fixture@example.test'},projectId:'fixture-project',assetId:'asset-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',assetStorageKey:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.png',imageHash:'',agent:{id:'fixture-agent',token:'fixture-bearer-not-logged'},cookie:'reader_wb_session=fixture-private-cookie',snapshotSecretRecordId:'fixture-secret-project',snapshotSecretValue:secretValue};
  const original=Buffer.from('fixture-png-original\0private'),owner='fixture-owner',id='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';state.imageHash=hash(original);
  const iv=randomBytes(12),secretCipher=createCipheriv('aes-256-gcm',createHash('sha256').update(master).digest(),iv),ciphertext=Buffer.concat([secretCipher.update(JSON.stringify({apiKey:state.snapshotSecretValue})),secretCipher.final()]);const encrypted=['v1',iv.toString('base64url'),secretCipher.getAuthTag().toString('base64url'),ciphertext.toString('base64url')].join('.');
  const data:Record<string,Record<string,string|null>[]>=Object.fromEntries(['topics','digests','digest_items','generation_runs','page_views','page_dwells','wb_users','wb_sessions','wb_agents','wb_records','wb_article_ingest_keys','wb_record_versions','wb_record_secrets','wb_idempotency','wb_audit'].map(name=>[name,[]]));
  data.wb_users=[{id:owner,email:state.identity.email,password_hash:'fixture-salted-hash-long-enough'}];data.wb_sessions=[{token_hash:'fixturehash',user_id:owner}];data.wb_agents=[{id:state.agent.id}];data.wb_records=[{id:state.projectId,kind:'projects',data:JSON.stringify({body:'Persisted Linux fixture draft'}),revision:'2'}];data.wb_record_versions=[{record_id:state.projectId,revision:'1'},{record_id:state.projectId,revision:'2'}];data.wb_record_secrets=[{record_id:state.snapshotSecretRecordId,encrypted}];
  const tables=Object.entries(data).map(([name,rows])=>{const columns=Object.keys(rows[0]||{id:''}).map(name=>({name,type:'text',nullable:false,ordinal:1,defaultSha256:null,collation:null}));return {name,columns,primaryKey:['id'],columnSha256:hash(JSON.stringify(columns))};});
  const schemaHash=hash(JSON.stringify({tables,sequences:[],schemaObjects:[],optionalTablesAbsent:[]}));
  const frames:Record<string,any>[]=[{type:'capture-context',format:'reader-private-source-artifact/1',id,ownerId:owner,namespace:'f'.repeat(64),mode:'rehearsal',cutoverFrozen:false},{type:'database-schema',format:'reader-source-snapshot/1',tables,sequences:[],schemaObjects:[],optionalTablesAbsent:[],schemaSha256:schemaHash}];
  const receipts=[];let totalRows=0;const dataHash=createHash('sha256').update('[]\n');
  for(const table of tables){const cells=data[table.name].map(row=>table.columns.map(column=>row[column.name]));if(cells.length)frames.push({type:'table-rows',table:table.name,offset:0,cells});const receipt={name:table.name,rowCount:cells.length,dataSha256:hash(cells.map(row=>JSON.stringify(row)+'\n').join('')),columnSha256:table.columnSha256};frames.push({type:'table-end',table:table.name,...receipt});delete frames.at(-1)!.name;receipts.push(receipt);dataHash.update(JSON.stringify(receipt)+'\n');totalRows+=cells.length;}
  frames.push({type:'media-file',storageKey:state.assetStorageKey,assetIds:[state.assetId],association:'referenced'},{type:'media-chunk',storageKey:state.assetStorageKey,index:0,base64:original.toString('base64')},{type:'media-file-end',storageKey:state.assetStorageKey,size:original.length,sha256:state.imageHash,chunks:1},{type:'archive-manifest',format:'reader-private-source-artifact/1',complete:true,mode:'rehearsal',cutoverFrozen:false,database:{tables:receipts,totalRows,schemaSha256:schemaHash,dataSha256:dataHash.digest('hex'),isolation:'repeatable-read-read-only'},media:{complete:true,kind:'reader-workbench-source-media',fileCount:1,referencedFiles:1,totalBytes:original.length}});
  mutate?.(frames);const chunks:Buffer[]=[];const writer=await createSourceSnapshotArchiveWriter({masterKey:master,id,sink:{async write(bytes){chunks.push(Buffer.from(bytes));},async abort(){chunks.length=0;}}});for(const frame of frames)await writer.write(frame);const sealed=await writer.finish(),bytes=Buffer.concat(chunks);
  const summary={id,createdAt:sealed.header.createdAt,downloadUrl:'/api/workbench/source-snapshots?id='+id,mode:'rehearsal',cutoverFrozen:false,archive:{bytes:bytes.length,cipherHash:hash(bytes),plainHash:sealed.plaintextSha256,frames:sealed.frames},database:{tables:tables.length,rows:totalRows,schemaHash,dataHash:frames.at(-1)!.database.dataSha256},media:{files:1,bytes:original.length}};
  return {bytes,state,summary};
}

test('fixture archive readback authenticates real archive-writer bytes and returns hashes and counts only',async()=>{
  const fixture=await snapshotFixture(),result=verifyFormalSnapshotArchive(fixture.bytes,master,fixture.summary,fixture.state);
  assert.equal(result.verified,true);assert.equal(result.databaseTables,15);assert.equal(result.mediaFiles,1);assert.equal(result.fixtureSecretRoundtripVerified,true);assert.equal(result.originalSha256,fixture.state.imageHash);
  for(const secret of [master,fixture.state.snapshotSecretValue,fixture.state.cookie,fixture.state.agent.token,fixture.state.identity.email,'Persisted Linux fixture draft'])assert.equal(JSON.stringify(result).includes(secret),false);
});

test('archive key, ciphertext, authenticated plaintext receipts and fixture content cannot be substituted',async()=>{
  const fixture=await snapshotFixture();assert.throws(()=>verifyFormalSnapshotArchive(fixture.bytes,'wrong-fixture-key-'+'f'.repeat(32),fixture.summary,fixture.state));
  const tampered=Buffer.from(fixture.bytes);tampered[tampered.length-1]^=1;assert.throws(()=>verifyFormalSnapshotArchive(tampered,master,{...fixture.summary,archive:{...fixture.summary.archive,cipherHash:hash(tampered)}},fixture.state));
  assert.throws(()=>verifyFormalSnapshotArchive(fixture.bytes,master,{...fixture.summary,archive:{...fixture.summary.archive,plainHash:'f'.repeat(64)}},fixture.state));
  for(const change of [(frames:Record<string,any>[])=>{frames.find(frame=>frame.type==='table-rows'&&frame.table==='wb_records')!.offset=1;},(frames:Record<string,any>[])=>{frames.find(frame=>frame.type==='table-end')!.dataSha256='f'.repeat(64);},(frames:Record<string,any>[])=>{frames.find(frame=>frame.type==='media-chunk')!.base64=Buffer.from('different original').toString('base64');},(frames:Record<string,any>[])=>{frames.at(-1)!.complete=false;},(frames:Record<string,any>[])=>{frames[0].cutoverFrozen=true;}]){const bad=await snapshotFixture(change);assert.throws(()=>verifyFormalSnapshotArchive(bad.bytes,master,bad.summary,bad.state));}
  assert.throws(()=>verifyFormalSnapshotArchive(fixture.bytes,master,fixture.summary,{...fixture.state,snapshotSecretValue:'wrong secret'}));
});

test('snapshot HTTP verifier gates anonymous and Agent before Owner fixture create/download and never accepts external origins',async()=>{
  let fixture=await snapshotFixture(),secretValue='';let summaryCreated=false;const calls:{path:string;method:string;auth:string}[]=[];
  const mocked=mock.method(globalThis,'fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(String(input)),headers=new Headers(init?.headers),method=init?.method||'GET',auth=headers.has('cookie')?'owner':headers.has('authorization')?'agent':'anonymous';calls.push({path:url.pathname+url.search,method,auth});assert.equal(url.origin,'http://127.0.0.1:5589');
    if(url.pathname==='/api/workbench/records/projects'){const body=JSON.parse(String(init?.body));secretValue=body.secrets.apiKey;return Response.json({item:{id:fixture.state.snapshotSecretRecordId}},{status:201});}
    if(auth!=='owner')return Response.json({code:auth==='anonymous'?'unauthorized':'owner_required'},{status:auth==='anonymous'?401:403});
    if(method==='POST'){fixture=await snapshotFixture(undefined,secretValue);summaryCreated=true;return Response.json({item:fixture.summary},{status:201});}
    if(!url.search)return Response.json({items:summaryCreated?[fixture.summary]:[]});
    return new Response(fixture.bytes,{headers:{'content-type':'application/octet-stream','cache-control':'private, no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-disposition':'attachment; filename="reader-private-snapshot-'+fixture.summary.id+'.rwbs"'}});
  });
  try{
    const result=await verifyFormalSourceSnapshot({origin:'http://127.0.0.1:5589',originHeader:'http://127.0.0.1:5589'},fixture.state,master);assert.equal(result.verified,true);assert.equal(result.ownerDownloadStatus,200);assert.equal(result.anonymousStatus,401);assert.equal(result.agentStatus,403);assert.equal(JSON.stringify(result).includes(secretValue),false);
    assert.deepEqual(calls.slice(0,4).map(call=>[call.auth,call.method]),[['anonymous','GET'],['anonymous','POST'],['agent','GET'],['agent','POST']]);assert.ok(calls.some(call=>call.auth==='agent'&&call.path.includes('?id=')));assert.ok(calls.some(call=>call.auth==='owner'&&call.path.includes('?id=')));
    const count=calls.length;await assert.rejects(verifyFormalSourceSnapshot({origin:'http://example.invalid:5589',originHeader:'http://example.invalid:5589'},fixture.state,master));assert.equal(calls.length,count);
  }finally{mocked.mock.restore();}
});
