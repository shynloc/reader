import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {POST} from '../src/app/api/workbench/[...path]/route';
import {requireActor,setupOwner} from '../src/lib/workbench/auth';
import {createRecord} from '../src/lib/workbench/records';
import {prepareMetricExport} from '../src/lib/workbench/metric-export';
import {metricImportRequestBody,parseMetricFile} from '../src/lib/workbench/metric-import';

mkdirSync(join(process.cwd(),'var'),{recursive:true});delete process.env.DATABASE_URL;process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','metric-export-route-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177'});
test('exported rows can be submitted through the actual metric route in both declaration modes',async()=>{
 const origin='http://127.0.0.1:4177',setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'export-route@example.test',name:'Fixture',password:'Only fixture password 2026!'}),cookie=setup.cookie.split(';')[0],owner=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}})),account=await createRecord('accounts',{name:'Fixture',platform:'x'},owner),stamp='2026-10-28T00:00:00Z',note='x'.repeat(650000);
 const rows=[1,2].map(n=>({id:'metric-fixture-'+n,kind:'metrics' as const,revision:1,createdAt:stamp,updatedAt:stamp,data:{accountId:account.id,asOf:'2026-10-28',source:'test-'+n,note,values:{followers:n,original:'9007199254740993'}}})),coverage=(n:number)=>({loaded:n,total:n,hasMore:false,changed:false,cursor:'end'});
 try{
  const result=await prepareMetricExport(rows,[account],coverage(2),coverage(1),'all'),preview=await parseMetricFile(result.chunks[0].content,result.chunks[0].name,[account],[]);assert.equal(preview.length,2);
  for(let i=0;i<2;i++){
   const item=preview[i],body=JSON.stringify(metricImportRequestBody(item,i===0));assert.ok(new TextEncoder().encode(body).length<2_000_000);
   const response=await POST(new Request(origin+'/api/workbench/records/metrics',{method:'POST',headers:{cookie,origin,'content-type':'application/json','idempotency-key':item.requestKey!+(i===0?':numeric-input-v1':''),'x-workbench-expected-owner':owner.id},body}),{params:Promise.resolve({path:['records','metrics']})});
   const value=await response.json();assert.equal(response.status,201,JSON.stringify(value));assert.equal(value.item.data.note,note);assert.equal(value.item.data.rawSource.note,note);assert.equal(value.item.data.values.original,'9007199254740993');
  }
  const over=JSON.stringify({data:{accountId:account.id,note:'x'.repeat(2_000_000)}}),response=await POST(new Request(origin+'/api/workbench/records/metrics',{method:'POST',headers:{cookie,origin,'content-type':'application/json'},body:over}),{params:Promise.resolve({path:['records','metrics']})});assert.equal(response.status,413);assert.equal((await response.json()).code,'body_too_large');
  const bounded=async<T>(promise:Promise<T>)=>{let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('超限请求未及时结束')),5000);})]);}finally{if(timer)clearTimeout(timer);}};
  for(const [path,limit] of [['records/metrics',2_000_000],['backup-preview',25_000_000]] as const){
   for(const declared of [false,true]){
    let pulls=0,cancelled=false,finish!:()=>void;const stopped=new Promise<void>(resolve=>{finish=resolve;}),chunk=new Uint8Array(declared?64:Math.floor(limit/2)+1);
    const stream=new ReadableStream<Uint8Array>({pull(controller){pulls++;controller.enqueue(chunk);},cancel(){cancelled=true;finish();}});
    const headers:Record<string,string>={cookie,origin,'content-type':'application/json'};if(declared)headers['content-length']=String(limit+1);
    const request=new Request(origin+'/api/workbench/'+path,{method:'POST',headers,body:stream,duplex:'half'} as RequestInit);
    const rejected=await bounded(POST(request,{params:Promise.resolve({path:path.split('/')})}));assert.equal(rejected.status,413);assert.equal((await rejected.json()).code,'body_too_large');await bounded(stopped);assert.equal(cancelled,true);assert.ok(pulls<10,'超限后不应持续读取');
   }
  }
 }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
