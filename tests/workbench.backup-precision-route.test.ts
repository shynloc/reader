import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {POST} from '../src/app/api/workbench/[...path]/route';
import {requireActor,setupOwner} from '../src/lib/workbench/auth';
import {listRecords} from '../src/lib/workbench/records';

mkdirSync(join(process.cwd(),'var'),{recursive:true});delete process.env.DATABASE_URL;process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','backup-precision-route-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177'});
test('backup HTTP preview and restore reject unsafe raw numbers before any write',async()=>{
  const origin='http://127.0.0.1:4177',setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'backup-precision@example.test',name:'Fixture',password:'Synthetic fixture password!'}),cookie=setup.cookie.split(';')[0],actor=await requireActor(new Request(origin+'/api/workbench/bootstrap',{headers:{cookie}})),date='2026-10-09T00:00:00.000Z';
  const backup=(number:string)=>`{"version":1,"exportedAt":"${date}","records":{"accounts":[{"id":"backup-precision-account","kind":"accounts","revision":1,"createdAt":"${date}","updatedAt":"${date}","data":{"name":"Fixture","platform":"x","nested":{"value":${number}}}}]}}`,send=(action:string,body:string)=>POST(new Request(origin+'/api/workbench/'+action,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body}),{params:Promise.resolve({path:[action]})});
  try{
    const safe=backup('0.125'),preview=await send('backup-preview',`{"backup":${safe}}`);assert.equal(preview.status,200);const plan=await preview.json();assert.equal(plan.canRestore,true);
    for(const raw of ['0.1234567890123456789','9007199254740993','1e-999','-0'])for(const action of ['backup-preview','backup-restore']){const result=await send(action,`{"backup":${backup(raw)},"previewHash":"${plan.previewHash}"}`);assert.equal(result.status,400);assert.equal((await result.json()).code,'backup_number_requires_string');}
    assert.equal((await listRecords('accounts',actor,{limit:100})).length,0);
    const safeRestore=await send('backup-restore',`{"backup":${safe},"previewHash":"${plan.previewHash}"}`);assert.equal(safeRestore.status,200);assert.equal(((await listRecords('accounts',actor,{limit:100}))[0].data.nested as {value:number}).value,0.125);
    const text=backup('"0.1234567890123456789"').replace('backup-precision-account','backup-precision-text'),textPlan=await (await send('backup-preview',`{"backup":${text}}`)).json(),restored=await send('backup-restore',`{"backup":${text},"previewHash":"${textPlan.previewHash}"}`);assert.equal(restored.status,200);assert.equal(((await listRecords('accounts',actor,{limit:100})).find(item=>item.id==='backup-precision-text')!.data.nested as {value:string}).value,'0.1234567890123456789');
    const selfExport=JSON.stringify({version:1,exportedAt:date,records:{accounts:[{id:'self-export-account',kind:'accounts',revision:1,createdAt:date,updatedAt:date,data:{name:'Fixture',platform:'x',custom:1e20}}],metrics:[{id:'self-export-metric',kind:'metrics',revision:1,createdAt:date,updatedAt:date,data:{accountId:'self-export-account',values:{followers:1e20}}}]}}),selfPlan=await (await send('backup-preview',`{"backup":${selfExport}}`)).json(),selfRestore=await send('backup-restore',`{"backup":${selfExport},"previewHash":"${selfPlan.previewHash}"}`);assert.equal(selfRestore.status,200);const restoredAccount=(await listRecords('accounts',actor,{limit:100})).find(item=>item.id==='self-export-account')!,restoredMetric=(await listRecords('metrics',actor,{limit:100})).find(item=>item.id==='self-export-metric')!;assert.equal(restoredAccount.data.custom,1e20);assert.equal((restoredMetric.data.values as {followers:number}).followers,1e20);assert.equal(restoredMetric.data.metricUnverifiedAfterRestore,true);
    const bad=await send('backup-preview','{"version":1,"records":{},"records":{}}');assert.equal(bad.status,400);assert.equal((await bad.json()).code,'invalid_json');
  }finally{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
