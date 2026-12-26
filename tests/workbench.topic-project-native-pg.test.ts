import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import net from 'node:net';
import type {Actor} from '../src/lib/workbench/types';

const run=promisify(execFile);
async function freePort(){const server=net.createServer();await new Promise<void>((yes,no)=>server.once('error',no).listen(0,'127.0.0.1',yes));const port=(server.address() as net.AddressInfo).port;await new Promise<void>((yes,no)=>server.close(error=>error?no(error):yes()));return port;}

test('topic project action serializes independent actors on isolated native PostgreSQL',{skip:process.env.READER_RUN_TOPIC_NATIVE_PG!=='1',timeout:240000},async()=>{
 const binary=resolve('var/pg16-portable/runtime-16.15-5/pgsql/bin');assert.ok(existsSync(join(binary,'initdb.exe'))&&existsSync(join(binary,'pg_ctl.exe')));
 await mkdir(resolve('var'),{recursive:true});const root=await mkdtemp(resolve('var','topic-project-native-fixture-')),data=join(root,'pgdata'),password=randomBytes(32).toString('hex'),pwFile=join(root,'password'),port=await freePort();await writeFile(join(root,'.synthetic-fixture'),randomBytes(16).toString('hex')+'\n',{flag:'wx'});await writeFile(pwFile,password+'\n',{flag:'wx',mode:0o600});let started=false;
 try{
  await run(join(binary,'initdb.exe'),['-D',data,'-U','postgres','--auth=scram-sha-256','--pwfile='+pwFile,'--encoding=UTF8','--no-locale'],{windowsHide:true,timeout:120000,maxBuffer:1024*1024});
  await run(join(binary,'pg_ctl.exe'),['-D',data,'-l',join(root,'postgres.log'),'-o','-h 127.0.0.1 -p '+port+' -F -c shared_buffers=16MB -c max_connections=15','-w','start'],{windowsHide:true,timeout:60000,maxBuffer:1024*1024});started=true;
  delete process.env.LOCAL_PGLITE_PATH;delete process.env.WB_LOCAL_FREEZE_TRACKING;process.env.DATABASE_URL=`postgresql://postgres:${password}@127.0.0.1:${port}/postgres`;process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
  const {createRecord,listRecords}=await import('../src/lib/workbench/records'),{startTopicProject}=await import('../src/lib/workbench/topic-project');
  const owner:Actor={id:'native-owner',name:'Synthetic owner',type:'owner',scopes:['*']},scopes=['topics:read','articles:read','projects:read','projects:write'];
  const actors:Actor[]=Array.from({length:6},(_,i)=>({id:'native-agent-'+i,name:'Synthetic agent',type:'agent',scopes}));
  const article=await createRecord('articles',{title:'Synthetic source',summary:'Actual fixture evidence'},owner),topic=await createRecord('topics',{title:'Synthetic topic',articleIds:[article.id]},owner);
  const results=await Promise.all(actors.map(actor=>startTopicProject(actor,{topicId:topic.id,revision:topic.revision})));
  assert.equal(new Set(results.map(result=>result.item.id)).size,1);assert.equal((await listRecords('projects',owner)).filter(record=>record.data.topicId===topic.id).length,1);
  const existing=results[0].item;assert.equal((existing.data.contextSnapshot as any).articles[0].revision,article.revision);
  await createRecord('projects',{title:'Another explicitly created project',topicId:topic.id},owner);
  await assert.rejects(startTopicProject(actors[0],{topicId:topic.id,revision:topic.revision}),error=>(error as {code:string}).code==='multiple_topic_projects');
 }finally{const state=globalThis as unknown as {readerPool?:{end:()=>Promise<void>}};if(state.readerPool){await state.readerPool.end();delete state.readerPool;}delete process.env.DATABASE_URL;if(started)await run(join(binary,'pg_ctl.exe'),['-D',data,'-m','fast','-w','stop'],{windowsHide:true,timeout:60000,maxBuffer:1024*1024});}
});
