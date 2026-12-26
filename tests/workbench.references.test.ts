import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createRecord,deleteRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {errorResponse} from '../src/lib/workbench/errors';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','references-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const owner:Actor={id:'references-owner',type:'owner',name:'Reference fixture Owner',scopes:['*']};
const invalid=(code:string)=>(error:any)=>error?.status===400&&error?.code===code;
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});

test('business relationships validate references without widening Agent scopes or publication access',async t=>{
  let accountA:WBRecord,accountB:WBRecord,topicA:WBRecord,topicB:WBRecord,projectA:WBRecord,projectB:WBRecord,openProject:WBRecord,variantA:WBRecord,variantB:WBRecord,unboundVariant:WBRecord,otherAccountVariant:WBRecord,publication:WBRecord,routine:WBRecord,asset:WBRecord,metricA:WBRecord,metricB:WBRecord,analysisA:WBRecord;
  const metric=(extra:Record<string,unknown>={},actor=owner)=>createRecord('metrics',{accountId:accountA.id,asOf:'2026-10-28',values:{views:0},...extra},actor);
  await t.test('existing unrelated records and optional unbound content remain compatible',async()=>{
    accountA=await createRecord('accounts',{name:'Account A',platform:'x',privateNote:'related-object-content-must-not-be-returned'},owner);accountB=await createRecord('accounts',{name:'Account B',platform:'x'},owner);
    topicA=await createRecord('topics',{title:'Topic A',articleIds:[],accountIds:[accountA.id]},owner);topicB=await createRecord('topics',{title:'Topic B',articleIds:[]},owner);
    projectA=await createRecord('projects',{title:'Project A',topicId:topicA.id,accountIds:[accountA.id]},owner);projectB=await createRecord('projects',{title:'Project B',topicId:topicB.id,accountIds:[accountA.id]},owner);openProject=await createRecord('projects',{title:'Unbound project',accountIds:[]},owner);
    variantA=await createRecord('variants',{title:'Variant A',projectId:projectA.id,accountId:accountA.id,platform:'x_post'},owner);variantB=await createRecord('variants',{title:'Variant B',projectId:projectB.id,accountId:accountA.id,platform:'x_post'},owner);unboundVariant=await createRecord('variants',{title:'No fixed account',projectId:openProject.id,platform:'x_post'},owner);otherAccountVariant=await createRecord('variants',{title:'Other account variant',projectId:openProject.id,accountId:accountB.id,platform:'x_post'},owner);
    publication=await createRecord('tasks',{title:'Internal frozen publication',type:'publish',accountId:accountA.id,variantId:variantA.id,status:'manual',snapshot:{title:'Frozen title',body:'Frozen content'}},owner,{allowPublicationMutation:true});
    routine=await createRecord('tasks',{title:'Ordinary operating task',topicId:topicA.id,projectId:projectA.id,accountId:accountA.id,accountIds:[accountA.id]},owner);
    asset=await createRecord('assets',{name:'Private asset relationship fixture',status:'archived',origin:'upload',storageKey:'reference-only-fixture.png'},owner);
    metricA=await metric();metricB=await metric({accountId:accountB.id});assert.equal(metricA.data.values&&typeof metricA.data.values,'object');
    assert.ok(await metric({taskId:publication.id,variantId:variantA.id,projectId:projectA.id,sourceAssetId:asset.id}));
    assert.ok(await metric({variantId:unboundVariant.id,accountId:accountB.id}));
    assert.ok(await createRecord('tasks',{title:'Legacy task without new relationships'},owner));
  });
  await t.test('dangling and wrong-kind metric references are rejected individually',async()=>{
    for(const field of ['taskId','variantId','projectId','sourceAssetId'])await assert.rejects(metric({[field]:'missing-reference'}),invalid('missing_reference'));
    await assert.rejects(metric({taskId:accountA.id}),invalid('missing_reference'));
    for(const value of [1,{},[],true,'unsafe/id'])await assert.rejects(metric({taskId:value}),invalid('invalid_reference'));
    assert.ok(await metric({taskId:null,variantId:''}));
  });
  await t.test('operating to-dos cannot be represented as a published-content association',async()=>{await assert.rejects(metric({taskId:routine.id}),invalid('invalid_metric_task'));});
  await t.test('publication, explicit variant and project target accounts must match the metric account',async()=>{
    await assert.rejects(metric({taskId:publication.id,accountId:accountB.id}),invalid('reference_account_mismatch'));
    await assert.rejects(metric({variantId:otherAccountVariant.id}),invalid('reference_account_mismatch'));
    await assert.rejects(metric({projectId:projectA.id,accountId:accountB.id}),invalid('reference_account_mismatch'));
  });
  await t.test('explicit content relationships cannot contradict the publication or one another',async()=>{
    await assert.rejects(metric({taskId:publication.id,variantId:variantB.id}),invalid('reference_mismatch'));
    await assert.rejects(metric({variantId:variantA.id,projectId:projectB.id}),invalid('reference_mismatch'));
    await assert.rejects(metric({taskId:publication.id,projectId:projectB.id}),invalid('reference_mismatch'));
    assert.ok(await metric({taskId:publication.id,projectId:projectA.id}));
  });
  await t.test('updating references revalidates the merged record and rolls back on inconsistency',async()=>{
    const original=await metric({taskId:publication.id,variantId:variantA.id,projectId:projectA.id});
    await assert.rejects(updateRecord('metrics',original.id,{variantId:variantB.id},original.revision,owner),invalid('reference_mismatch'));
    const unchanged=await getRecord('metrics',original.id,owner);assert.equal(unchanged.revision,1);assert.equal(unchanged.data.variantId,variantA.id);
  });
  await t.test('analyses and derived topics reference real snapshots and analyses',async()=>{
    analysisA=await createRecord('analyses',{title:'Analysis A',accountId:accountA.id,metricIds:[metricA.id]},owner);
    assert.ok(await createRecord('topics',{title:'Analysis-derived topic',analysisId:analysisA.id},owner));
    await assert.rejects(createRecord('analyses',{metricIds:['missing-metric']},owner),invalid('missing_reference'));
    await assert.rejects(createRecord('topics',{title:'Missing analysis',analysisId:'missing-analysis'},owner),invalid('missing_reference'));
    await assert.rejects(createRecord('analyses',{accountId:accountA.id,metricIds:[metricB.id]},owner),invalid('reference_account_mismatch'));
    assert.ok(await createRecord('analyses',{title:'Explicit cross-account review',metricIds:[metricA.id,metricB.id]},owner));
  });
  await t.test('normal task references require real topics, projects and accounts',async()=>{
    for(const field of ['topicId','projectId','accountId'])await assert.rejects(createRecord('tasks',{title:'Dangling routine task',[field]:'missing-reference'},owner),invalid('missing_reference'));
    await assert.rejects(createRecord('tasks',{title:'Dangling account list',accountIds:['missing-account']},owner),invalid('missing_reference'));
    await assert.rejects(createRecord('tasks',{title:'Conflicting topic',topicId:topicB.id,projectId:projectA.id},owner),invalid('reference_mismatch'));
    await assert.rejects(createRecord('tasks',{title:'Conflicting project account',projectId:projectA.id,accountId:accountB.id},owner),invalid('reference_account_mismatch'));
    await assert.rejects(createRecord('tasks',{title:'Conflicting primary account',accountId:accountA.id,accountIds:[accountB.id]},owner),invalid('reference_account_mismatch'));
    assert.ok(await createRecord('tasks',{title:'Multi-account routine',projectId:openProject.id,accountIds:[accountA.id,accountB.id]},owner));
  });
  await t.test('invalid or excessive reference lists fail before relationship lookup',async()=>{
    for(const metricIds of ['not-an-array',[null],[''],[false],Array(501).fill(metricA.id)])await assert.rejects(createRecord('analyses',{metricIds},owner),invalid('invalid_reference'));
    for(const accountIds of [[null],[''],[false],Array(101).fill(accountA.id)])await assert.rejects(createRecord('tasks',{title:'Invalid account list',accountIds},owner),invalid('invalid_reference'));
  });
  await t.test('write-only Agents can attach known IDs without receiving target contents or additional read privileges',async()=>{
    const writer:Actor={id:'metrics-only-writer',name:'Metrics writer',type:'agent',scopes:['metrics:write']},scopes=[...writer.scopes];
    const created=await metric({taskId:publication.id,variantId:variantA.id,projectId:projectA.id,sourceAssetId:asset.id},writer);
    assert.equal(JSON.stringify(created).includes('related-object-content-must-not-be-returned'),false);assert.equal(JSON.stringify(created).includes('Frozen content'),false);assert.deepEqual(writer.scopes,scopes);
    for(const [kind,id]of [['accounts',accountA.id],['tasks',publication.id],['metrics',created.id]] as const)await assert.rejects(getRecord(kind,id,writer),(e:any)=>e.status===403&&e.code==='insufficient_scope');
    try{await metric({variantId:otherAccountVariant.id},writer);assert.fail('must reject');}catch(e){const response=await errorResponse(e).text();assert.equal(response.includes('related-object-content-must-not-be-returned'),false);assert.equal(response.includes(String(accountB.data.name)),false);}
    await assert.rejects(metric({}, {...writer,scopes:['metrics:read']}),(e:any)=>e.status===403);
    const taskWriter:Actor={id:'tasks-only-writer',name:'Task writer',type:'agent',scopes:['tasks:write']};assert.ok(await createRecord('tasks',{title:'Agent routine',projectId:projectA.id,accountId:accountA.id},taskWriter));await assert.rejects(getRecord('projects',projectA.id,taskWriter),(e:any)=>e.status===403);
  });
  await t.test('publication creation, frozen changes and deletion remain behind their dedicated boundaries',async()=>{
    await assert.rejects(createRecord('tasks',{title:'Forged publish task',type:'publish',accountId:accountA.id},owner),(e:any)=>e.status===403&&e.code==='publication_prepare_required');
    await assert.rejects(updateRecord('tasks',publication.id,{status:'published'},publication.revision,owner),(e:any)=>e.status===403&&e.code==='publication_task_immutable');
    await assert.rejects(deleteRecord('tasks',publication.id,publication.revision,owner),(e:any)=>e.status===403&&e.code==='publication_action_required');
    const named=await updateRecord('tasks',publication.id,{note:'Ordinary note remains editable'},publication.revision,owner);assert.equal(named.data.status,'manual');assert.deepEqual(named.data.snapshot,publication.data.snapshot);
    await assert.rejects(metric({taskId:routine.id}),invalid('invalid_metric_task'));
  });
  await t.test('archived status preserves history, while soft deletion follows existing reference rules',async()=>{
    projectA=await updateRecord('projects',projectA.id,{status:'archived'},projectA.revision,owner);assert.ok(await metric({projectId:projectA.id,sourceAssetId:asset.id}));
    await deleteRecord('assets',asset.id,asset.revision,owner);await assert.rejects(metric({sourceAssetId:asset.id}),invalid('missing_reference'));
    const temporary=await createRecord('projects',{title:'Soft deletion fixture'},owner);await deleteRecord('projects',temporary.id,temporary.revision,owner);await assert.rejects(metric({projectId:temporary.id}),invalid('missing_reference'));
  });
});
