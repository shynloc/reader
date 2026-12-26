/** Synthetic loopback-only native-draft evidence shared by DR and its regression test. */
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {query} from '../src/lib/db';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {preparePublication,executePublicationTask} from '../src/lib/workbench/publishing';
import {claimNativeDraft,nativeDraftState} from '../src/lib/workbench/native-drafts';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

const cases=['published','unknown'] as const;
const variantId=(name:typeof cases[number])=>'dr-native-'+name+'-variant';
type RemoteDraft={id:number;status:string;title:string;content:string;excerpt?:string;slug?:string;tags?:unknown;categories?:unknown;featured_media?:unknown};
const returned=(item:RemoteDraft)=>({id:item.id,status:item.status,title:{raw:item.title},content:{raw:item.content},excerpt:{raw:item.excerpt||''},slug:item.slug||'',tags:item.tags||[],categories:item.categories||[],featured_media:item.featured_media||0,link:'https://example.invalid/dr-native/'+item.id});

export async function seedNativeDraftRecoveryFixture(actor:Actor){
  const remotes=new Map<number,RemoteDraft>();let nextId=701,draftCreates=0,publicWrites=0,unknownAccepted=0;
  const server=createServer(async(req,res)=>{
    try{
      const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const bytes=Buffer.concat(chunks),body=bytes.length?JSON.parse(bytes.toString()):{},path=req.url||'';
      res.setHeader('Content-Type','application/json');
      if(path==='/wp-json/wp/v2/users/me?context=edit'){res.end(JSON.stringify({id:1,slug:'fixture',capabilities:{edit_posts:true,publish_posts:true}}));return;}
      if(path==='/wp-json/wp/v2/posts'&&req.method==='POST'){
        assert.equal(body.status,'draft');const item:RemoteDraft={...body,id:nextId++};remotes.set(item.id,item);draftCreates++;res.end(JSON.stringify(returned(item)));return;
      }
      const match=/^\/wp-json\/wp\/v2\/posts\/(\d+)(\?context=edit)?$/.exec(path),item=match?remotes.get(Number(match[1])):undefined;
      if(item&&req.method==='GET'){res.end(JSON.stringify(returned(item)));return;}
      if(item&&req.method==='POST'){
        assert.deepEqual(body,{status:'publish'});item.status='publish';publicWrites++;
        // The remote accepted the write, but no response reaches the caller. The result must stay uncertain.
        if(item.id===702){unknownAccepted++;res.destroy();return;}
        res.end(JSON.stringify(returned(item)));return;
      }
      res.statusCode=404;res.end('{}');
    }catch{res.statusCode=500;res.end('{}');}
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  try{
    const baseUrl='http://127.0.0.1:'+(server.address() as {port:number}).port;
    const connector=await createRecord('connectors',{name:'Isolated DR native connector',transport:'wordpress',baseUrl,username:'fixture',apiKey:process.env.DR_FIXTURE_SECRET!,timeoutMs:2000},actor,{id:'dr-native-connector'});
    const account=await createRecord('accounts',{name:'Isolated DR native account',platform:'wordpress',handle:'fixture',connectorId:connector.id},actor,{id:'dr-native-account'});
    const project=await createRecord('projects',{title:'Isolated DR native project',accountIds:[account.id]},actor,{id:'dr-native-project'});
    for(const name of cases){
      const variant=await createRecord('variants',{title:'Isolated DR native '+name,body:'## Synthetic recovery fixture\n\nFrozen evidence for '+name+'.',platform:'wordpress',projectId:project.id,accountId:account.id},actor,{id:variantId(name)});
      const source=(await preparePublication(actor,{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'draft'})).item;assert.equal(source.data.status,'draft');
      const continuation=(await preparePublication(actor,{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'publish',fromDraftTaskId:source.id})).item;
      assert.equal(continuation.data.status,name==='published'?'published':'uncertain');assert.equal(continuation.data.remoteId,name==='published'?'701':'702');
      if(name==='unknown'){assert.equal(continuation.data.remoteWriteOutcome,'unknown');assert.equal(continuation.data.requiresVerification,true);}
      const native=continuation.data.nativeDraft as Record<string,unknown>,state=await nativeDraftState(String(native.key),source.id);
      assert.equal(state.public_task_id,continuation.id);assert.equal(state.operation_task_id,name==='unknown'?continuation.id:null);assert.equal(state.head_task_id,source.id);
    }
    assert.equal(draftCreates,2);assert.equal(publicWrites,2);assert.equal(unknownAccepted,1);
    assert.equal((await query('SELECT COUNT(*)::int AS count FROM wb_publication_draft_state')).rows[0].count,2);
    return {rows:2,createdThroughPublicationServices:true,publishedSlot:true,unknownPublicAndOperationSlot:true,localDraftCreates:draftCreates,localPublicWrites:publicWrites,acceptedWriteWithDroppedResponse:unknownAccepted,realPlatformCalls:0};
  }finally{await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});}
}

async function caseRecords(name:typeof cases[number],actor:Actor){
  const variant=await getRecord('variants',variantId(name),actor),account=await getRecord('accounts','dr-native-account',actor);
  const tasks=(await query<{id:string}>('SELECT id FROM wb_records WHERE kind=$1 AND data->>\'variantId\'=$2 ORDER BY id',['tasks',variant.id])).rows;
  const records=await Promise.all(tasks.map(row=>getRecord('tasks',row.id,actor))),source=records.find(row=>row.data.action==='draft'&&!row.data.fromDraftTaskId),continuation=records.find(row=>row.data.action==='publish'&&row.data.fromDraftTaskId);
  assert.ok(source&&continuation);return {variant,account,source,continuation};
}
function frozen(record:WBRecord){return JSON.stringify({snapshot:record.data.snapshot,snapshotHash:record.data.snapshotHash,formattedSnapshotHash:record.data.formattedSnapshotHash,remoteId:record.data.remoteId,remoteDraftId:record.data.remoteDraftId,nativeDraft:record.data.nativeDraft,fromDraftTaskId:record.data.fromDraftTaskId});}

/** Runs before restore quarantine: rejection must come from the restored fence, not disabled tasks. */
export async function verifyNativeDraftRecoveryFixture(actor:Actor){
  // Read before invoking the lazy business API: absence must fail instead of creating an empty replacement table.
  const existing=(await query('SELECT * FROM wb_publication_draft_state ORDER BY native_key')).rows;assert.equal(existing.length,2);
  const originalFetch=globalThis.fetch;let fetchAttempts=0;
  globalThis.fetch=async()=>{fetchAttempts++;throw new Error('A restored occupied native slot must not contact any endpoint.');};
  try{
    const outcomes:Record<string,unknown>={};
    for(const name of cases){
      const {variant,account,source,continuation}=await caseRecords(name,actor),native=continuation.data.nativeDraft as Record<string,unknown>,key=String(native.key);
      const originalSource=frozen(source),originalContinuation=frozen(continuation),originalState=existing.find(row=>row.native_key===key);assert.ok(originalState);
      assert.equal(originalState.public_task_id,continuation.id);assert.equal(originalState.operation_task_id,name==='unknown'?continuation.id:null);
      assert.equal(continuation.data.status,name==='published'?'published':'uncertain');
      const duplicate=(await preparePublication(actor,{variantId:variant.id,revision:variant.revision,accountId:account.id,action:'publish',fromDraftTaskId:source.id})).item;
      assert.equal(duplicate.id,continuation.id);assert.equal(duplicate.data.status,continuation.data.status);
      const executed=(await executePublicationTask(continuation.id,actor)).item;assert.equal(executed.id,continuation.id);assert.equal(executed.data.status,continuation.data.status);
      const changed=await updateRecord('variants',variant.id,{note:'Post-restore administrative review; frozen content unchanged'},variant.revision,actor);
      assert.equal((await preparePublication(actor,{variantId:changed.id,revision:changed.revision,accountId:account.id,action:'publish',fromDraftTaskId:source.id})).item.id,continuation.id);
      const blocked=(error:any)=>error.code==='draft_publication_exists';
      await assert.rejects(()=>preparePublication(actor,{variantId:changed.id,revision:changed.revision,accountId:account.id,action:'update-draft',fromDraftTaskId:source.id}),blocked);
      await assert.rejects(()=>claimNativeDraft(key,source.id,'dr-native-duplicate-'+name,'publish'),blocked);
      assert.equal(frozen(await getRecord('tasks',source.id,actor)),originalSource);assert.equal(frozen(await getRecord('tasks',continuation.id,actor)),originalContinuation);
      assert.deepEqual((await query('SELECT * FROM wb_publication_draft_state WHERE native_key=$1',[key])).rows[0],originalState);
      outcomes[name]={existingTaskReused:true,reexecuteKeptStatus:true,administrativeRevisionDidNotRepublish:true,differentPublicClaimBlocked:true,updateDraftBlocked:true,frozenSnapshotsPreserved:true,fenceRowUnchanged:true,...(name==='unknown'?{statusStillUncertain:true,publicAndOperationSlotRetained:true}:{})};
    }
    assert.equal(fetchAttempts,0);return {tablePresentBeforeLazyAPI:true,rows:existing.length,...outcomes,endpointRequests:fetchAttempts,ranBeforeQuarantine:true};
  }finally{globalThis.fetch=originalFetch;}
}
