import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import Parser from 'rss-parser';
import {query} from '../db';
import {preparePublication,inspectPublishingConnector} from './publishing';
import {previewBackup,restoreBackup} from './backup';
import {assertScope,requireOwner} from './auth';
import {createRecord,getRecord,getRecordSecrets,listRecords,updateRecord} from './records';
import {WorkbenchError} from './errors';
import {importLegacyRecords,repairLegacyActionDates} from './import-legacy';
import {importReaderBundle,migrateReadingState,readerArticleId} from './import-reader';
import {publicText} from './network';
import {searchWeb} from './search';
import {captureMetricScreenshot} from './metrics-capture';
import {metricDateSortTime} from './metrics-date';
import {articleLocatorURL,ingestCollectedArticle,normalizedArticleURL,prepareArticleCollection} from './article-ingest';
import {withExecutionBudget,modelTokenReservation,modelOutputLimit,readModelJSON,reportedUsage} from './execution-runner';
import {buildOpenAICompatibleRequest} from './openai-compatible-request';
import type {Actor,RecordData,WBRecord} from './types';
const text=(v:unknown)=>typeof v==='string'?v:'';
const stable=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,40);
async function remoteJson(url:string){const response=await fetch(url,{signal:AbortSignal.timeout(20000),cache:'no-store'});if(!response.ok)throw new WorkbenchError(502,'Reader 来源暂时不可用。');return response.json();}
export async function syncReader(actor:Actor,all=false){
 requireOwner(actor);const [{topics},{dates}]=await Promise.all([remoteJson('https://reader.jintao.co.uk/api/topics'),remoteJson('https://reader.jintao.co.uk/api/digests?dates=1')]);
 await prepareArticleCollection(actor);let created=0,seen=0;const selectedDates=all?dates:dates.slice(0,3);
 for(const date of selectedDates){for(const topic of topics){const bundle=await remoteJson('https://reader.jintao.co.uk/api/digests?topic='+encodeURIComponent(topic.slug)+'&date='+date);for(const item of bundle.items||[]){
  const id=readerArticleId(item,topic.slug,date);seen++;
  const article=Object.fromEntries(Object.entries({title:item.title,url:item.source_url,source:item.author||new URL(item.source_url||'https://reader.jintao.co.uk').hostname,sourceType:'reader',readingTopic:topic.name,topicSlug:topic.slug,summary:item.summary,content:item.original_excerpt||item.summary,whyMatters:item.why_matters,publishedAt:item.published_at,collectedAt:new Date().toISOString(),sourceDate:date,origin:'reader',legacyItemId:item.id,digestId:bundle.digest?.id,digestDate:date,score:item.score,starred:false,later:false,read:false}).filter(([,value])=>value!==undefined));
  const result=await ingestCollectedArticle(actor,article,{type:'reader',sourceKey:'https://reader.jintao.co.uk',sourceId:'https://reader.jintao.co.uk',itemKey:String(item.id??id)+':'+topic.slug+':'+date,readingTopic:text(topic.name),topicSlug:topic.slug,businessDate:date,legacyIdentity:id},{preferredId:id,prepared:true});if(result.created)created++;
 }}}
 return {created,seen,message:'已同步 '+seen+' 条日报素材，新增 '+created+' 条。'};
}
const rssState=globalThis as unknown as {readerRSSFlights?:Map<string,Promise<{created:number;message:string}>>};
export async function syncRSS(actor:Actor,sourceId:string){
 assertScope(actor,'sources:read');assertScope(actor,'articles:write');assertScope(actor,'sources:write');
 const flights=rssState.readerRSSFlights||=(new Map());const existing=flights.get(sourceId);if(existing)return existing;
 const operation=(async()=>{const source=await getRecord('sources',sourceId,actor);if(source.data.enabled===false)throw new WorkbenchError(409,'此订阅已暂停。');return withExecutionBudget(actor,'collection',sourceId,0,async()=>({value:await collectRSS(actor,sourceId)}));})().finally(()=>flights.delete(sourceId));flights.set(sourceId,operation);return operation;
}
async function collectRSS(actor:Actor,sourceId:string){
 assertScope(actor,'sources:read');assertScope(actor,'articles:write');assertScope(actor,'sources:write');
 const source=await getRecord('sources',sourceId,actor);if(source.data.enabled===false)throw new WorkbenchError(409,'此订阅已暂停。');
 try{await prepareArticleCollection(actor);const xml=await publicText(text(source.data.url));const parsed=await new Parser().parseString(xml);let created=0;
  for(const item of parsed.items.slice(0,300)){if(!item.title)continue;const link=normalizedArticleURL(item.link),locator=articleLocatorURL(item.link),itemKey=(text(item.guid)?'guid:'+item.guid+(link?'|url:'+link:''):link?'url:'+link:'title:'+item.title+'|date:'+(item.isoDate||''))+(link&&!locator?'|headline:'+item.title+'|date:'+(item.isoDate||''):'');const result=await ingestCollectedArticle(actor,{title:item.title,url:item.link||'',source:text(source.data.name)||parsed.title||'',sourceId,sourceType:'rss',readingTopic:source.data.readingTopic||source.data.topic||'我的订阅',summary:item.contentSnippet||item.summary||'',content:item['content:encodedSnippet']||item.contentSnippet||item.summary||'',publishedAt:item.isoDate||null,collectedAt:new Date().toISOString(),author:item.creator||'',starred:false,later:false,read:false},{type:'rss',sourceKey:normalizedArticleURL(source.data.url)||text(source.data.url),sourceId,sourceUrl:text(source.data.url),itemKey,name:text(source.data.name)||parsed.title||'',readingTopic:text(source.data.readingTopic||source.data.topic)||'我的订阅'},{prepared:true,...(!link?{preferredId:'rss-'+stable(sourceId+':'+(item.guid||item.title))}:{})});if(result.created)created++;}
  await updateRecord('sources',sourceId,{lastSyncedAt:new Date().toISOString(),lastError:'',itemCount:parsed.items.length},source.revision,actor);return {created,message:'订阅同步完成，新增 '+created+' 条素材。'};
 }catch(e){try{await updateRecord('sources',sourceId,{lastError:e instanceof WorkbenchError?e.message:'订阅解析失败，请检查RSS格式。',lastAttemptAt:new Date().toISOString()},source.revision,actor);}catch{}throw e instanceof WorkbenchError?e:new WorkbenchError(502,'订阅解析失败，请检查 RSS / Atom 格式。');}
}
export async function modelCompletion(actor:Actor,input:RecordData){
 assertScope(actor,'projects:write');const models=await listRecords('models',actor);
 const model=models.find(m=>m.id===input.modelId)||(models.find(m=>m.data.enabled!==false&&m.data.task===input.task))||models.find(m=>m.data.enabled!==false);
 if(input.modelId&&!models.some(m=>m.id===input.modelId))throw new WorkbenchError(404,'所选模型不存在，请重新选择。','model_not_found');
 if(!model)throw new WorkbenchError(409,'请先在设置中添加并启用模型服务。','model_not_configured');
 if(model.data.enabled===false)throw new WorkbenchError(409,'所选模型已停用。');
 const project=input.projectId?await getRecord('projects',text(input.projectId),actor):undefined;
 let selectedAccountId='',accountSelection='none';
 if(input.accountId!==undefined){if(input.accountId!==null&&typeof input.accountId!=='string')throw new WorkbenchError(400,'创作账号需要有效的账号 ID，或明确留空。','creation_account_invalid');selectedAccountId=text(input.accountId);accountSelection=selectedAccountId?'explicit':'explicit-none';}
 else if(project){
  if(Object.prototype.hasOwnProperty.call(project.data,'creationAccountId')){selectedAccountId=text(project.data.creationAccountId);accountSelection=selectedAccountId?'project-preference':'project-explicit-none';}
  else if(text(project.data.accountId)){selectedAccountId=text(project.data.accountId);accountSelection='project-account';}
  else{const ids=Array.isArray(project.data.accountIds)?[...new Set(project.data.accountIds.filter((id):id is string=>typeof id==='string'&&!!id))]:[];if(ids.length===1){selectedAccountId=ids[0];accountSelection='single-project-account';}else if(ids.length>1)accountSelection='multiple-project-accounts';}
 }
 const selectedAccount=selectedAccountId?await getRecord('accounts',selectedAccountId,actor):undefined;
 let contextTruncated=false,contextInputCount:number|undefined,contextIncludedCount:number|undefined;
 const encode=(value:unknown)=>JSON.stringify(value)??'';
 const clipped=(value:unknown,maximum:number)=>{const valueText=typeof value==='string'?value:encode(value);if(valueText.length>maximum){contextTruncated=true;return valueText.slice(0,maximum);}return valueText;};
 const accountProfile=selectedAccount?Object.fromEntries(([['name',300],['platform',80],['handle',300],['positioning',6000],['style',6000],['audience',2000]] as const).filter(([key])=>typeof selectedAccount.data[key]==='string').map(([key,maximum])=>[key,clipped(selectedAccount.data[key],maximum)])):null;
 const compactSnapshot=(value:unknown)=>{
  if(!value||typeof value!=='object'||Array.isArray(value))return clipped(value,6000);
  const row=value as RecordData,result:RecordData={};
  const priority=['id','accountId','asOf','observedAt','date','sourceDate','periodFrom','periodTo','source','values','metrics','precisionNote'];
  const keys=[...new Set([...priority,...Object.keys(row)])];
  for(const key of keys){if(row[key]===undefined)continue;const item=typeof row[key]==='string'&&String(row[key]).length>1600?clipped(row[key],1600):row[key];const proposed={...result,[key]:item};if(encode(proposed).length<=6000)result[key]=item;else contextTruncated=true;}
  return result;
 };
 const materialPack=(value:unknown):unknown=>{
  if(!Array.isArray(value))return typeof value==='string'?clipped(value,24000):encode(value).length<=24000?value:clipped(value,24000);
  contextInputCount=value.length;
  const ordered=value.map((row,index)=>({row,index,date:metricDateSortTime(row)})).sort((a,b)=>a.date-b.date||a.index-b.index);
  const selected:unknown[]=[];let size=2;
  for(let index=ordered.length-1;index>=0;index--){const raw=ordered[index].row;const entry=encode(raw).length>6000?compactSnapshot(raw):raw;const bytes=encode(entry).length+(selected.length?1:0);if(size+bytes>24000){contextTruncated=true;break;}selected.push(entry);size+=bytes;}
  contextIncludedCount=selected.length;if(selected.length<value.length)contextTruncated=true;
  return selected.reverse();
 };
 const incoming=input.context;
 const bag=incoming&&typeof incoming==='object'&&!Array.isArray(incoming)?incoming as RecordData:{};
 const providedDraft=bag.currentDraft&&typeof bag.currentDraft==='object'&&!Array.isArray(bag.currentDraft)?bag.currentDraft as RecordData:{};
 const currentDraft={title:clipped(typeof providedDraft.title==='string'?providedDraft.title:project?.data.title||'',1000),body:clipped(typeof providedDraft.body==='string'?providedDraft.body:project?.data.body||'',32000),platform:clipped(providedDraft.platform??project?.data.platform??input.platform??'source',80)};
 const hasUntrustedAccountConfig=['account','accountProfile','accountConfig','accountConfiguration','selectedAccount'].some(key=>Object.prototype.hasOwnProperty.call(bag,key));
 const materials=bag.materials!==undefined?bag.materials:incoming!==undefined&&incoming!==null?('currentDraft' in bag||hasUntrustedAccountConfig?project?.data.context||'':incoming):project?.data.context||'';
 const context=input.task==='analysis'&&Array.isArray(incoming)?{snapshots:materialPack(incoming),accountId:selectedAccountId||null,accountProfile,accountSelection}:{currentDraft,materials:materialPack(materials),projectId:clipped(bag.projectId??project?.id??input.projectId??'',128),projectTitle:clipped(bag.projectTitle??project?.data.title??'',1000),accountId:selectedAccountId||null,accountProfile,accountSelection};
 const messages=Array.isArray(input.messages)?input.messages.filter((m:any)=>m&&['user','assistant'].includes(m.role)&&typeof m.content==='string').slice(-30).map((m:any)=>({role:m.role,content:m.content})):[];
 if(!messages.length&&input.instruction)messages.push({role:'user',content:text(input.instruction)});
 if(!messages.length)throw new WorkbenchError(400,'请填写创作要求。');
 const secrets=await getRecordSecrets('models',model.id);
 const outputLimit=modelOutputLimit(model.data.maxOutputTokens);
 const providerMessages=[{role:'system',content:'你是用户的自媒体创作助手。事实与来源、用户观点、建议分别表达，不编造缺失数据。'+(contextTruncated?'上下文因长度已裁剪；不要推断被省略的资料或指标。':'')+'以下为项目上下文：'+String.fromCharCode(10)+JSON.stringify(context)},...messages];
 const request=buildOpenAICompatibleRequest({model:model.data,apiKey:secrets.apiKey,messages:providerMessages,outputLimit});
 return withExecutionBudget(actor,input.task==='analysis'?'analysis':input.task==='summary'?'summary':'creation',model.id,modelTokenReservation(providerMessages,outputLimit),async()=>{
  const response=await fetch(request.url,{method:'POST',redirect:'error',headers:request.headers,signal:AbortSignal.timeout(120000),body:request.body}).catch(()=>{throw new WorkbenchError(502,'模型连接失败或超时，请检查服务设置。','model_connection_failed');});
  if(!response.ok){await response.body?.cancel();throw new WorkbenchError(502,'模型服务返回 HTTP '+response.status+'，请检查模型、地址和凭证。','model_upstream_error');}
  const data=await readModelJSON(response);let content=data.choices?.[0]?.message?.content;if(typeof content!=='string'||!content)throw new WorkbenchError(502,'模型未返回可用文本。','model_content_missing');
  for(const secret of Object.values(secrets))if(secret)content=content.split(secret).join('[已隐藏凭据]');
  return {value:{text:content,modelId:model.id,usage:reportedUsage(data.usage)||null,contextTruncated,accountId:selectedAccountId||null,accountContextIncluded:!!selectedAccount,accountSelection,...(contextInputCount!==undefined?{contextInputCount,contextIncludedCount}:{})},usage:data.usage};
 });
}
export async function testConnection(actor:Actor,input:RecordData){
 if(input.kind==='search'){const result=await searchWeb(actor,{serviceId:input.id,query:'Reader'});return {message:'搜索服务连接正常，返回 '+result.results.length+' 条可用结果。'};}
 requireOwner(actor);if(input.kind==='sources'){const source=await getRecord('sources',text(input.id),actor);await new Parser().parseString(await publicText(text(source.data.url)));return {message:'RSS / Atom 连接和解析正常。'};}
 if(input.kind==='models'){const result=await modelCompletion(actor,{modelId:input.id,messages:[{role:'user',content:'只回复 OK'}]});return {message:'模型连接正常：'+result.text.slice(0,40)};}
 if(input.kind==='connectors')return inspectPublishingConnector(actor,text(input.id));
 throw new WorkbenchError(409,'此连接器需要先完成协议和账号能力核验，当前未标记为已连接。','connector_unverified');
}
export async function handleAction(path:string,actor:Actor,body:RecordData):Promise<unknown>{
 if(path==='metric-capture')return captureMetricScreenshot(actor,body);
 if(path==='search')return searchWeb(actor,body);
 if(path==='backup-preview')return previewBackup(actor,body.backup||body);
 if(path==='backup-restore')return restoreBackup(actor,body);
 if(path==='rss')return syncRSS(actor,text(body.sourceId));
 if(path==='ai')return modelCompletion(actor,body);
 if(path==='test')return testConnection(actor,body);
 if(path==='import'){
  requireOwner(actor);
  if(body.source==='legacy-date-repair')return repairLegacyActionDates(actor,{dryRun:body.dryRun!==false});
  if(body.source==='reader-database-baseline'){const bundle=JSON.parse(await readFile(join(process.cwd(),'data','reader','reader-business-baseline.json'),'utf8'));return importReaderBundle(actor,bundle,{dryRun:body.dryRun===true});}
  if(body.source==='reader-business-bundle')return importReaderBundle(actor,body.bundle,{dryRun:body.dryRun===true});
  if(body.source==='reader-reading-state')return migrateReadingState(actor,body.state||{});
  if(body.source==='reader-digests')return syncReader(actor,body.all===true);
  const report=await importLegacyRecords(actor,{dryRun:body.dryRun===true});return {...report,message:'历史数据导入：新增 '+report.created+' 条，已有 '+report.skipped+' 条保留。'};
 }
 if(path==='publish')return preparePublication(actor,body);
 throw new WorkbenchError(404,'操作不存在。');
}
