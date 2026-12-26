import {listenFetchFixture} from './helpers/fetch-fixture';
import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createServer,type Server} from 'node:http';
import {modelCompletion} from '../src/lib/workbench/actions';
import {createRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {preparePublication} from '../src/lib/workbench/publishing';
import {wordpressCategories} from '../src/lib/platform-format';
import {compareSourceBaseline,createSourceBaseline} from '../src/lib/workbench/source-baseline';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-creation-context-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const owner:Actor={id:'creation-context-owner',name:'Creation context fixture',type:'owner',scopes:['*']};let server:Server|undefined;
after(async()=>{if(server)await new Promise<void>(resolve=>{server!.close(()=>resolve());server!.closeAllConnections();});const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;});
test('WordPress categories preserve IDs, names and one normalized save/export representation',()=>{
  assert.deepEqual(wordpressCategories('AI观察, 12， 实测\n12, ai观察'),['AI观察',12,'实测']);assert.deepEqual(wordpressCategories([12,' AI观察 ',12,'ai观察']),[12,'AI观察']);assert.deepEqual(wordpressCategories(undefined),[]);assert.deepEqual(wordpressCategories(''),[]);
  for(const value of [{id:12},[{}],[true],[0],[-1],[1.3],['0'],['9'.repeat(50)],['x'.repeat(201)],Array(51).fill('category')])assert.throws(()=>wordpressCategories(value));
});
test('AI account context is server-selected, scoped and limited to public creative fields',async(t)=>{
  const requests:any[]=[];server=createServer(async(req,res)=>{const parts:Buffer[]=[];for await(const part of req)parts.push(Buffer.from(part));requests.push(JSON.parse(Buffer.concat(parts).toString()));res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{content:'Fixture creative reply'}}],usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5}}));});await listenFetchFixture(server!);const base='http://127.0.0.1:'+(server.address() as any).port;
  const model=await createRecord('models',{name:'Fixture creative model',baseUrl:base,model:'fixture-model',enabled:true},owner),account=await createRecord('accounts',{name:'真实测试账号',platform:'wechat',handle:'fixture_handle',positioning:'行业观察与实测',style:'克制、清楚、有依据',audience:'关注AI的创作者',connectorId:'DO_NOT_SEND_CONNECTOR_ID',metrics:{followers:987654321},apiKey:'DO_NOT_SEND_ACCOUNT_KEY',headers:{Authorization:'DO_NOT_SEND_ACCOUNT_AUTH'},privateSetting:'DO_NOT_SEND_OTHER_CONFIG'},owner),second=await createRecord('accounts',{name:'另一个测试账号',platform:'x',positioning:'另一个账号定位'},owner),project=await createRecord('projects',{title:'Creative fixture',body:'Current saved source',context:'Only supplied source facts',accountIds:[account.id]},owner);
  const prompt=()=>JSON.parse(requests.at(-1).messages[0].content.split('以下为项目上下文：\n')[1]);
  await t.test('explicit account IDs use stored whitelist fields and ignore client account objects',async()=>{
    const result=await modelCompletion(owner,{modelId:model.id,projectId:project.id,accountId:account.id,accountProfile:{positioning:'SPOOFED_POSITION',apiKey:'CLIENT_CREDENTIAL'},context:{accountConfig:{connectorId:'CLIENT_CONNECTOR',apiKey:'CLIENT_ACCOUNT_KEY'},currentDraft:{title:'Current working title',body:'Current working body',platform:'wechat'}},instruction:'Create a short draft'});const context=prompt();assert.deepEqual(context.accountProfile,{name:'真实测试账号',platform:'wechat',handle:'fixture_handle',positioning:'行业观察与实测',style:'克制、清楚、有依据',audience:'关注AI的创作者'});assert.equal(context.accountId,account.id);assert.equal(context.currentDraft.body,'Current working body');assert.equal(result.accountContextIncluded,true);assert.equal(result.accountSelection,'explicit');const serialized=JSON.stringify(requests.at(-1));for(const secret of ['DO_NOT_SEND_CONNECTOR_ID','987654321','DO_NOT_SEND_ACCOUNT_KEY','DO_NOT_SEND_ACCOUNT_AUTH','DO_NOT_SEND_OTHER_CONFIG','SPOOFED_POSITION','CLIENT_CREDENTIAL','CLIENT_CONNECTOR','CLIENT_ACCOUNT_KEY'])assert.equal(serialized.includes(secret),false,secret);
  });
  await t.test('project-only/MCP-style calls infer exactly one saved account and explicitly report ambiguous projects',async()=>{
    const inferred=await modelCompletion(owner,{modelId:model.id,projectId:project.id,instruction:'Use the unique account'});assert.equal(inferred.accountId,account.id);assert.equal(inferred.accountSelection,'single-project-account');const multi=await createRecord('projects',{title:'Multiple target fixture',accountIds:[account.id,second.id]},owner),result=await modelCompletion(owner,{modelId:model.id,projectId:multi.id,instruction:'General source draft'});assert.equal(result.accountContextIncluded,false);assert.equal(result.accountSelection,'multiple-project-accounts');assert.equal(prompt().accountProfile,null);
  });
  await t.test('Agents without accounts:read cannot fetch an explicit or implicitly unique profile',async()=>{
    const agent:Actor={id:'limited-creation-agent',name:'Limited creation agent',type:'agent',scopes:['models:read','projects:read','projects:write']},before=requests.length;for(const selection of [{accountId:account.id},{}])await assert.rejects(()=>modelCompletion(agent,{modelId:model.id,projectId:project.id,...selection,instruction:'No account read bypass'}),(error:any)=>error.status===403&&error.code==='insufficient_scope');assert.equal(requests.length,before);
    const allowed={...agent,scopes:[...agent.scopes,'accounts:read']};await modelCompletion(allowed,{modelId:model.id,projectId:project.id,accountId:account.id,instruction:'Permitted creative context'});assert.equal(prompt().accountProfile.positioning,'行业观察与实测');
  });
  await t.test('explicitly clearing an account sends no profile and never silently chooses another account',async()=>{
    const agent:Actor={id:'general-creation-agent',name:'General creative fixture',type:'agent',scopes:['models:read','projects:read','projects:write']};const result=await modelCompletion(agent,{modelId:model.id,projectId:project.id,accountId:'',instruction:'No account context requested'});assert.equal(result.accountContextIncluded,false);assert.equal(result.accountSelection,'explicit-none');assert.equal(prompt().accountProfile,null);const before=requests.length;await assert.rejects(()=>modelCompletion(owner,{modelId:model.id,projectId:project.id,accountId:'missing-account',instruction:'Never fallback'}),(error:any)=>error.status===404);await assert.rejects(()=>modelCompletion(owner,{modelId:model.id,accountId:{name:'forged'},instruction:'Invalid account selection'}),(error:any)=>error.code==='creation_account_invalid');assert.equal(requests.length,before);
  });
  await t.test('saved creation preference overrides target lists; a saved explicit none remains none',async()=>{
    let preferred=await createRecord('projects',{title:'Preferred account fixture',accountIds:[account.id],creationAccountId:second.id},owner);await modelCompletion(owner,{modelId:model.id,projectId:preferred.id,instruction:'Preferred creative account'});assert.equal(prompt().accountId,second.id);preferred=await updateRecord('projects',preferred.id,{creationAccountId:null},preferred.revision,owner);const result=await modelCompletion(owner,{modelId:model.id,projectId:preferred.id,instruction:'No saved account'});assert.equal(prompt().accountProfile,null);assert.equal(result.accountSelection,'project-explicit-none');
  });
  await t.test('nested configuration is never serialized through public creative fields, and long strings are bounded',async()=>{
    const unusual=await createRecord('accounts',{name:'Structured style fixture',platform:'x',style:{connectorId:'NESTED_DO_NOT_SEND'},positioning:'P'.repeat(7000),audience:42},owner);const result=await modelCompletion(owner,{modelId:model.id,accountId:unusual.id,instruction:'Bound creative profile'});assert.equal(prompt().accountProfile.positioning.length,6000);assert.equal('style' in prompt().accountProfile,false);assert.equal('audience' in prompt().accountProfile,false);assert.equal(JSON.stringify(prompt()).includes('NESTED_DO_NOT_SEND'),false);assert.equal(result.contextTruncated,true);
  });
  await t.test('WordPress category save/export survives revisions and reaches existing frozen publication metadata',async()=>{
    const values=wordpressCategories('AI观察, 12'),variant=await createRecord('variants',{projectId:project.id,platform:'wordpress',title:'WP category fixture',body:'Category source',categories:values},owner),updated=await updateRecord('variants',variant.id,{categories:wordpressCategories(['AI观察',12,'实测'])},variant.revision,owner),stored=await getRecord('variants',variant.id,owner);const exported=JSON.parse(JSON.stringify({title:stored.data.title,body:stored.data.body,categories:wordpressCategories(stored.data.categories)}));assert.deepEqual(exported.categories,['AI观察',12,'实测']);const wpAccount=await createRecord('accounts',{name:'WP metadata fixture',platform:'wordpress'},owner),manual=await preparePublication(owner,{variantId:updated.id,accountId:wpAccount.id,revision:updated.revision,action:'manual'});assert.deepEqual((manual.item.data.snapshot as any).categories,exported.categories);
  });
  await t.test('creative account metadata does not silently change the B04 public source baseline',async()=>{
    const baseline=await createSourceBaseline(project),current=await updateRecord('projects',project.id,{creationAccountId:second.id},project.revision,owner);assert.equal((await compareSourceBaseline(baseline,current)).status,'current');
  });
});
