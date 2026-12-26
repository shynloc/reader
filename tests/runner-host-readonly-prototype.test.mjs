import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,readFile,rm,unlink,symlink,readdir,link} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compareSyntheticFixture} from './fixtures/runner-host-readonly-prototype.mjs';
import {privateReleaseFingerprint} from '../src/lib/workbench/private-release-authority.ts';

const sha=value=>createHash('sha256').update(value).digest('hex');
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}':JSON.stringify(value);
const fp=value=>sha(canonical(value));
const H=value=>sha('synthetic:'+value);
function encode(record){const key=createHash('sha256').update('public-synthetic-runner-host-test-key').digest();return Buffer.from(JSON.stringify({record,mac:createHmac('sha256',key).update('reader-production-release-state-record:v2\0'+fp(record)).digest('hex')})+'\n');}
const stamp=(stage,label)=>({schemaStage:stage,hashDomain:stage==='reader6'?'reader-public6-inventory/1':'reader-workbench22-inventory/1',algorithm:'sha256-json-typed-pk/1',schemaSha256:H('schema:'+stage),dataSha256:H(label),protectedPublicSha256:H('public')});

async function fixture(){
  const dir=await mkdtemp(join(tmpdir(),'reader-runner-observer-fixture-'));const host=[],records=[],store=randomUUID(),source=H('source'),target=H('target');let previous=null,prior=null;
  for(let i=0;i<2;i++){
    const id=randomUUID(),kind=i?'apply':'prepare',before=prior||stamp('reader6','before'),after=stamp('workbench22','after'+i);
    const lease={format:'reader-production-release-lease-record/2',sequence:i,operationId:id,operationScope:kind,stateStoreId:store,stableTargetFingerprint:target,sourceFingerprint:source,imageId:'sha256:'+H('image'),bundleSha256:H('bundle'),runnerContainerId:H('runner'+i),backend:{pid:String(301+i),backendStartEpochMicros:'1793219900000007',postmasterStartEpochMicros:'1793219000000003'},previousLeaseSha256:previous,reconcilesOperationId:null};
    const leaseBytes=encode(lease),pending={format:'reader-production-release-pending/2',operationId:id,kind,leaseSha256:sha(leaseBytes),stateStoreId:store,stableTargetFingerprint:target,originalSourceFingerprint:source,originalImageId:lease.imageId,originalBundleSha256:lease.bundleSha256,approvedPlanSha256:H('plan'+i),backend:lease.backend,runnerContainerId:lease.runnerContainerId,before,after},pendingBytes=encode(pending);
    const terminal={format:'reader-production-release-terminal/2',operationId:id,leaseSha256:sha(leaseBytes),status:'completed',checkpointSha256:sha(pendingBytes),resolvesOperationId:null},terminalBytes=encode(terminal);
    const filenames=['lease-'+String(i).padStart(10,'0')+'.json','pending-'+id+'.json','terminal-'+id+'.json'];
    for(const [name,bytes] of filenames.map((n,j)=>[n,[leaseBytes,pendingBytes,terminalBytes][j]]))await writeFile(join(dir,name),bytes);
    host.push({kind,operationId:fp(id),source,target,image:fp(lease.imageId),runner:fp(lease.runnerContainerId),backend:fp(lease.backend),plan:pending.approvedPlanSha256,before:fp(before),after:fp(after),lease:sha(leaseBytes),pending:sha(pendingBytes),terminal:sha(terminalBytes)});records.push({lease,pending,terminal,filenames});previous=sha(leaseBytes);prior=after;
  }
  return {dir,host,records};
}
async function useFixture(fn){const f=await fixture();try{await fn(f);}finally{await rm(f.dir,{recursive:true,force:true});}}

test('reads both synthetic operations, compares exact records and grants no action',()=>useFixture(async f=>{
  for(const {lease,pending,terminal} of f.records)for(const record of [lease,pending,terminal])assert.equal(fp(record),privateReleaseFingerprint(record));
  const before=await Promise.all((await readdir(f.dir)).map(n=>readFile(join(f.dir,n))));
  assert.deepEqual(await compareSyntheticFixture(f.dir,f.host),{state:'REVIEW_REQUIRED',syntheticKeyOnly:true,hostAuthenticated:false,fenceVerified:false,mayCommit:false,mayRetry:false,mayRelease:false});
  const after=await Promise.all((await readdir(f.dir)).map(n=>readFile(join(f.dir,n))));assert.deepEqual(after,before);
}));
test('rejects missing or modified bytes, duplicate JSON keys, and unrecognized files',()=>useFixture(async f=>{
  const [name]=f.records[0].filenames,path=join(f.dir,name),original=await readFile(path);
  await unlink(path);await assert.rejects(compareSyntheticFixture(f.dir,f.host));await writeFile(path,original);
  const changed=Buffer.from(original);changed[changed.length-4]^=1;await writeFile(path,changed);await assert.rejects(compareSyntheticFixture(f.dir,f.host));
  await writeFile(path,original.toString().replace('{"record":','{"record":{},"record":'));await assert.rejects(compareSyntheticFixture(f.dir,f.host));await writeFile(path,original);
  await writeFile(join(f.dir,'unrecognized.json'),'{}');await assert.rejects(compareSyntheticFixture(f.dir,f.host));
}));
test('rejects valid-MAC broken chain, duplicated operation, changed pending or terminal identity',()=>useFixture(async f=>{
  const [name]=f.records[1].filenames,path=join(f.dir,name),original=await readFile(path);
  for(const patch of [{previousLeaseSha256:H('wrong')},{operationId:f.records[0].lease.operationId},{sourceFingerprint:H('wrong')},{backend:{...f.records[1].lease.backend,pid:'999'}}]){
    await writeFile(path,encode({...f.records[1].lease,...patch}));await assert.rejects(compareSyntheticFixture(f.dir,f.host));
  }
  await writeFile(path,original);
  for(const [index,patch] of [[1,{approvedPlanSha256:H('wrong')}],[2,{status:'applied-verified'}]]){
    const file=join(f.dir,f.records[0].filenames[index]),bytes=await readFile(file);await writeFile(file,encode({...([f.records[0].lease,f.records[0].pending,f.records[0].terminal][index]),...patch}));await assert.rejects(compareSyntheticFixture(f.dir,f.host));await writeFile(file,bytes);
  }
}));
test('rejects number-valued backend fields even when MACs, links and host projection match',()=>useFixture(async f=>{
  for(const name of f.records[1].filenames)await unlink(join(f.dir,name));
  const host=structuredClone(f.host[0]),original=f.records[0];
  assert.equal((await compareSyntheticFixture(f.dir,[host])).state,'REVIEW_REQUIRED');
  for(const [field,value] of [['pid',301],['backendStartEpochMicros',Number.MAX_SAFE_INTEGER+1],['postmasterStartEpochMicros',1793219000000003]]){
    const backend={...original.lease.backend,[field]:value},lease={...original.lease,backend},leaseBytes=encode(lease);
    const pending={...original.pending,backend,leaseSha256:sha(leaseBytes)},pendingBytes=encode(pending);
    const terminal={...original.terminal,leaseSha256:sha(leaseBytes),checkpointSha256:sha(pendingBytes)},terminalBytes=encode(terminal);
    for(const [name,bytes] of original.filenames.map((n,i)=>[n,[leaseBytes,pendingBytes,terminalBytes][i]]))await writeFile(join(f.dir,name),bytes);
    const projection={...host,backend:fp(backend),lease:sha(leaseBytes),pending:sha(pendingBytes),terminal:sha(terminalBytes)};
    await assert.rejects(compareSyntheticFixture(f.dir,[projection]));
  }
}));
test('rejects coherent MAC-authenticated chains that violate independent semantic invariants',async()=>{
  for(const kind of ['sequence','predecessor','source','same-checkpoint','continuity','pending-backend','zero-plan'])await useFixture(async f=>{
    let previous=null;const host=[];
    for(let i=0;i<2;i++){
      const old=f.records[i],lease={...old.lease,previousLeaseSha256:previous};
      if(i===1&&kind==='sequence')lease.sequence=0;
      if(i===1&&kind==='predecessor')lease.previousLeaseSha256=H('wrong predecessor');
      if(i===1&&kind==='source')lease.sourceFingerprint=H('different source');
      const leaseBytes=encode(lease);
      const pending={...old.pending,leaseSha256:sha(leaseBytes),originalSourceFingerprint:lease.sourceFingerprint};
      if(i===1&&kind==='same-checkpoint')pending.after=pending.before;
      if(i===1&&kind==='continuity')pending.before=stamp('workbench22','disconnected');
      if(i===1&&kind==='pending-backend')pending.backend={...pending.backend,pid:'999'};
      if(i===1&&kind==='zero-plan')pending.approvedPlanSha256='0'.repeat(64);
      const pendingBytes=encode(pending),terminal={...old.terminal,leaseSha256:sha(leaseBytes),checkpointSha256:sha(pendingBytes)},terminalBytes=encode(terminal);
      for(const [name,bytes] of old.filenames.map((n,j)=>[n,[leaseBytes,pendingBytes,terminalBytes][j]]))await writeFile(join(f.dir,name),bytes);
      host.push({...f.host[i],source:lease.sourceFingerprint,backend:fp(lease.backend),plan:pending.approvedPlanSha256,before:fp(pending.before),after:fp(pending.after),lease:sha(leaseBytes),pending:sha(pendingBytes),terminal:sha(terminalBytes)});
      previous=sha(leaseBytes);
    }
    await assert.rejects(compareSyntheticFixture(f.dir,host),kind);
  });
});
test('rejects disagreement in either host operation and absent host evidence',()=>useFixture(async f=>{
  for(const index of [0,1]){const host=structuredClone(f.host);host[index].backend=H('wrong');await assert.rejects(compareSyntheticFixture(f.dir,host));}
  await assert.rejects(compareSyntheticFixture(f.dir,[]));await assert.rejects(compareSyntheticFixture(f.dir,[f.host[0]]));
}));
test('rejects paths outside the marked temporary fixture',()=>useFixture(async f=>{
  await assert.rejects(compareSyntheticFixture(tmpdir(),f.host));
}));
test('rejects hard-linked records',()=>useFixture(async f=>{
  const path=join(f.dir,f.records[0].filenames[0]),external=f.dir+'-hardlink';await link(path,external);try{await assert.rejects(compareSyntheticFixture(f.dir,f.host));}finally{await unlink(external);}
}));
test('rejects symbolic links; Windows may not permit creating them',async t=>useFixture(async f=>{
  const name=f.records[0].filenames[0],path=join(f.dir,name),other=join(f.dir,f.records[0].filenames[1]);await unlink(path);
  try{await symlink(other,path);}catch(error){if(error.code==='EPERM'){t.skip('symbolic link creation unavailable');return;}throw error;}
  await assert.rejects(compareSyntheticFixture(f.dir,f.host));
}));
