import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {setupOwner,requireActor} from '../src/lib/workbench/auth';
import {createRecord,getRecord} from '../src/lib/workbench/records';
import {getWorkerHealth,tickWorkbenchJobs} from '../src/lib/workbench/worker';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-news-worker-test-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
process.env.APP_URL='http://127.0.0.1:4177';
Object.assign(process.env,{NODE_ENV:'test'});

test('news-only mode syncs feeds and Reader while never executing publication tasks',async()=>{
  const origin=process.env.APP_URL!;
  const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'news-worker@example.test',password:'Local worker fixture password!'});
  const owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie:setup.cookie.split(';')[0]}}));
  const now=Date.parse('2027-01-01T00:00:00Z');
  const due=await createRecord('tasks',{title:'Fixture',type:'publish',action:'publish',status:'queued',executionAuthorized:true},owner,{allowPublicationMutation:true});
  const feed=await createRecord('sources',{name:'Fixture RSS',url:'https://example.test/feed.xml',enabled:true,intervalMinutes:5},owner);
  let reads=0;const synced:string[]=[];
  process.env.WB_PUBLICATION_WORKER_DISABLED='1';
  try{
    const result=await tickWorkbenchJobs({now:()=>now,executePublicationTask:async()=>{throw new Error('publication must not run');},syncRSS:async(_actor,id)=>{synced.push(id);},syncReaderDatabase:async()=>{reads++;return {status:'idle'} as never;}});
    assert.equal(result.publicationsAttempted,0);assert.equal(result.stalePublicationsMarked,0);
    assert.equal((await getRecord('tasks',due.id,owner)).data.status,'queued');
    assert.deepEqual(synced,[feed.id]);assert.equal(reads,1);assert.equal(getWorkerHealth().publicationWorkerEnabled,false);
  }finally{delete process.env.WB_PUBLICATION_WORKER_DISABLED;const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};await (await state.readerEmbedded)?.close();state.readerEmbedded=undefined;}
});
