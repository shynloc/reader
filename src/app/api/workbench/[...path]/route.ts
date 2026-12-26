import {assertScope,createAgent,getCurrentUser,registrationStatus,listAgents,listAudit,loginOwner,logoutOwner,requireActor,revokeAgent,setupOwner} from '@/lib/workbench/auth';
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {errorResponse,readJson,WorkbenchError} from '@/lib/workbench/errors';
import {createRecord,deleteRecord,getCounts,getHistory,getRecord,getRecordScanVersions,listRecords,scanRecords,updateRecord} from '@/lib/workbench/records';
import {collectArticleRecord} from '@/lib/workbench/collect-article-record';
import {isRecordKind,type RecordData} from '@/lib/workbench/types';
import {handleAction} from '@/lib/workbench/actions';
import {getWorkbenchHealth} from '@/lib/workbench/health';
import {publicationAction} from '@/lib/workbench/publishing';
import {listReadingThemes,createReadingTheme,updateReadingTheme,archiveReadingTheme} from '@/lib/workbench/reading-themes';
import {searchWorkbench} from '@/lib/workbench/workbench-search';
import {correctMetric} from '@/lib/workbench/metric-correction';
import {normalizeMetricInputDeclarations} from '@/lib/workbench/metric-input-proof';
import {jsonNumberRoundTrips,parseMetricJSONLossless} from '@/lib/workbench/metric-import-numbers';
import {deriveAnalysisAction} from '@/lib/workbench/analysis-actions';
import {startTopicProject} from '@/lib/workbench/topic-project';
import {startArticleTopic} from '@/lib/workbench/article-topic';
import {platformMetricsAction} from '@/lib/workbench/platform-metrics';
import {reviewXRenderImport} from '@/lib/workbench/x-render-review';
import {reviewPresetCreate} from '@/lib/workbench/preset-recovery';
import {preparePublicationBatch,getPublicationBatch,listPublicationBatches,startPublicationBatchRow,reconcilePublicationBatchRow} from '@/lib/workbench/publication-batches';
import {getExecutionPolicy,updateExecutionPolicy,getExecutionUsage,getExecutionNotifications,updateExecutionNotifications,type ExecutionTask} from '@/lib/workbench/execution-policy';
export const runtime='nodejs';
export const dynamic='force-dynamic';
type Context={params:Promise<{path:string[]}>};
const json=(body:unknown,status=200,headers:Record<string,string>={})=>Response.json(body,{status,headers:{'Cache-Control':'no-store',...headers}});
function asData(value:unknown):RecordData{if(!value||typeof value!=='object'||Array.isArray(value))throw new WorkbenchError(400,'data 必须是对象。','invalid_data');return value as RecordData;}
async function readMetricJson(req:Request){
  const copy=req.clone();let body:Record<string,unknown>;try{body=await readJson(req);}catch(error){void copy.body?.cancel().catch(()=>{});throw error;}let unsafe;
  try{unsafe=parseMetricJSONLossless(await copy.text()).preservedNumbers;}catch{throw new WorkbenchError(400,'指标请求包含重复字段或无法安全解析。','invalid_json');}
  if(unsafe.some(item=>item.path[0]==='data'))throw new WorkbenchError(400,'指标数据中有无法无损表示的 JSON 数字，请将原始数字写成字符串后重试。','metric_number_requires_string');
  return body;
}
async function readBackupJson(req:Request){
  const copy=req.clone();let body:Record<string,unknown>;try{body=await readJson(req,25_000_000);}catch(error){void copy.body?.cancel().catch(()=>{});throw error;}let unsafe;
  try{unsafe=parseMetricJSONLossless(await copy.text()).numberTokens;}catch{throw new WorkbenchError(400,'备份包含重复字段或无法安全解析。','invalid_json');}
  if(unsafe.some(item=>!jsonNumberRoundTrips(item.token)))throw new WorkbenchError(400,'备份包含无法无损表示的 JSON 数字，请先将对应原始数字改为字符串并核对字段类型。','backup_number_requires_string');
  return body;
}
async function handler(req:Request,context:Context){
  try{
    const {path=[]}=await context.params;const method=req.method,url=new URL(req.url);
    if(path[0]==='auth'){
      if(path[1]==='status'&&method==='GET'){
        const [registration,user]=await Promise.all([registrationStatus(),getCurrentUser(req)]);return json({...registration,authenticated:!!user,...(user?{user}:{})});
      }
      if(path[1]==='setup'&&method==='POST'){const result=await setupOwner(req,await readJson(req));return json({user:result.user},201,{'Set-Cookie':result.cookie});}
      if(path[1]==='login'&&method==='POST'){const result=await loginOwner(req,await readJson(req));return json({user:result.user},200,{'Set-Cookie':result.cookie});}
      if(path[1]==='logout'&&method==='POST')return json({ok:true},200,{'Set-Cookie':await logoutOwner(req)});
      throw new WorkbenchError(404,'身份接口不存在。','not_found');
    }
    const actor=await requireActor(req);
    if(path[0]==='publication-batches'){
      const expected=req.headers.get('x-workbench-expected-owner');if(!expected||actor.type!=='owner'||actor.id!==expected)throw new WorkbenchError(409,'当前登录身份已变化，请重新登录后确认。','expected_owner_mismatch');
      if(method==='POST'){
        if(path.length===1)return json(await preparePublicationBatch(actor,await readJson(req)));
        if(path.length===5&&path[2]==='rows'&&path[4]==='start')return json(await startPublicationBatchRow(actor,path[1],path[3],await readJson(req,8192)));
        if(path.length===5&&path[2]==='rows'&&path[4]==='reconcile')return json(await reconcilePublicationBatchRow(actor,path[1],path[3],await readJson(req,8192)));
      }
      if(method==='GET'&&path.length===1)return json(await listPublicationBatches(actor,url.searchParams.get('projectId')||''));
      if(method==='GET'&&path.length===2)return json(await getPublicationBatch(actor,path[1]));
      throw new WorkbenchError(404,'批次接口不存在。','not_found');
    }
    if(path.length===1&&path[0]==='x-render-review'&&method==='POST'){
      const expected=req.headers.get('x-workbench-expected-owner');if(!expected||actor.type!=='owner'||actor.id!==expected)throw new WorkbenchError(409,'当前登录身份已变化，请重新登录后复核。','expected_owner_mismatch');
      return json({item:await reviewXRenderImport(actor,await readJson(req,8192))});
    }
    if(path.length===1&&path[0]==='preset-create-review'&&method==='POST'){
      const expected=req.headers.get('x-workbench-expected-owner');if(!expected||actor.type!=='owner'||actor.id!==expected)throw new WorkbenchError(409,'当前登录身份已变化，请以原账号重新登录。','expected_owner_mismatch');
      return json(await reviewPresetCreate(actor,await readJson(req,8192)));
    }
    if(path.length===1&&path[0]==='policy'){
      if(method==='GET')return json(await getExecutionPolicy(actor));
      if(method==='PUT')return json(await updateExecutionPolicy(actor,await readJson(req)));
    }
    if(path.length===1&&path[0]==='usage'&&method==='GET')return json(await getExecutionUsage(actor,{task:(url.searchParams.get('task')||undefined) as ExecutionTask|undefined,limit:url.searchParams.has('limit')?Number(url.searchParams.get('limit')):undefined,offset:url.searchParams.has('offset')?Number(url.searchParams.get('offset')):undefined}));
    if(path.length===1&&path[0]==='notifications'){
      if(method==='GET')return json(await getExecutionNotifications(actor,{unread:['1','true'].includes(url.searchParams.get('unread')||''),status:(url.searchParams.get('status')||undefined) as 'open'|'recovered'|undefined,limit:url.searchParams.has('limit')?Number(url.searchParams.get('limit')):undefined,offset:url.searchParams.has('offset')?Number(url.searchParams.get('offset')):undefined}));
      if(method==='PATCH')return json(await updateExecutionNotifications(actor,await readJson(req)));
    }
    if(path.length===1&&path[0]==='search-records'&&method==='GET')return json(await searchWorkbench(actor,{q:url.searchParams.get('q'),kind:url.searchParams.get('kind'),limit:url.searchParams.get('limit')??undefined,offset:url.searchParams.get('offset')??undefined}));
    if(path.length===1&&path[0]==='publication-action'&&method==='POST')return json(await publicationAction(actor,await readJson(req)));
    if(path.length===1&&path[0]==='metric-correction'&&method==='POST'){const body=await readMetricJson(req),key=req.headers.get('idempotency-key'),expected=req.headers.get('x-workbench-expected-owner'),inputs=body.numericInputs;if(inputs&&typeof inputs==='object'&&!Array.isArray(inputs)&&Object.keys(inputs).length&&actor.type==='owner'&&(!expected||expected!==actor.id))throw new WorkbenchError(409,'当前所有者与核对时不同，请重新核对。','expected_owner_mismatch');if(key&&body.idempotencyKey!==undefined&&body.idempotencyKey!==key)throw new WorkbenchError(400,'请求头与正文的幂等键不一致。','invalid_idempotency_key');return json(await correctMetric(actor,key?{...body,idempotencyKey:key}:body));}
    if(path.length===1&&path[0]==='analysis-action'&&method==='POST')return json(await deriveAnalysisAction(actor,await readJson(req)));
    if(path.length===1&&path[0]==='topic-project'&&method==='POST'){
      const expected=req.headers.get('x-workbench-expected-owner');if(expected!==null&&(actor.type!=='owner'||actor.id!==expected))throw new WorkbenchError(409,'当前登录身份已变化，请刷新后核对。','expected_owner_mismatch');
      return json(await startTopicProject(actor,await readJson(req,8192)));
    }
    if(path.length===1&&path[0]==='article-topic'&&method==='POST'){
      const expected=req.headers.get('x-workbench-expected-owner');if(expected!==null&&(actor.type!=='owner'||actor.id!==expected))throw new WorkbenchError(409,'当前登录身份已变化，请刷新后核对。','expected_owner_mismatch');
      return json(await startArticleTopic(actor,await readJson(req,8192)));
    }
    if(path.length===1&&path[0]==='platform-metrics'&&method==='POST')return json(await platformMetricsAction(actor,await readJson(req,40000)));
    if(path[0]==='reading-themes'){
      if(path.length===1&&method==='GET')return json({items:await listReadingThemes(actor)});
      if(path.length===1&&method==='POST')return json({item:await createReadingTheme(actor,await readJson(req))},201);
      if(path.length===2&&method==='PATCH')return json({item:await updateReadingTheme(actor,Number(path[1]),await readJson(req))});
      if(path.length===2&&method==='DELETE'){await archiveReadingTheme(actor,Number(path[1]));return json({ok:true});}
    }
    if(path.length===1&&['rss','ai','search','test','import','publish','metric-capture','backup-preview','backup-restore'].includes(path[0])&&method==='POST')return json(await handleAction(path[0],actor,path[0].startsWith('backup-')?await readBackupJson(req):await readJson(req,path[0]==='import'?25_000_000:2_000_000)));
    if(path.length===1&&path[0]==='health'&&method==='GET')return json(await getWorkbenchHealth(actor));
    if(path.length===1&&path[0]==='record-scan-versions'&&method==='GET')return json({versions:await getRecordScanVersions(actor)});
    if(path[0]==='bootstrap'&&method==='GET'){const health=await getWorkbenchHealth(actor);return json({user:actor,counts:await getCounts(actor),worker:health.worker,health});}
    if(path[0]==='agents'){
      if(path.length===1&&method==='GET')return json({items:await listAgents(actor)});
      if(path.length===1&&method==='POST')return json({item:await createAgent(actor,await readJson(req))},201);
      if(path.length===2&&method==='DELETE'){await revokeAgent(actor,path[1]);return json({ok:true});}
    }
    if(path[0]==='audit'&&method==='GET')return json({items:await listAudit(actor)});
    if(path[0]==='records'&&path[1]&&isRecordKind(path[1])){
      const kind=path[1],id=path[2];
      if(!id&&method==='GET'){
        if(url.searchParams.get('scan')==='id'){const limit=Number(url.searchParams.get('limit')||500),after=url.searchParams.get('after')||'';if(url.searchParams.has('offset')||url.searchParams.has('q'))throw new WorkbenchError(400,'游标分页不能与偏移或搜索混用。','invalid_pagination');const items=await scanRecords(kind,actor,{limit,after});return json({items,nextCursor:items.length===limit?items.at(-1)!.id:null});}
        const limit=Math.min(Math.max(Number(url.searchParams.get('limit')||500),1),2000),offset=Math.max(Number(url.searchParams.get('offset')||0),0);
        if(!Number.isInteger(limit)||!Number.isInteger(offset))throw new WorkbenchError(400,'分页参数无效。','invalid_pagination');
        const items=await listRecords(kind,actor,{limit,offset,q:url.searchParams.get('q')||undefined});return json({items,nextOffset:items.length===limit?offset+limit:null});
      }
      if(!id&&method==='POST'){
        const expectedOwner=req.headers.get('x-workbench-expected-owner');if((kind==='formatPresets'||kind==='metrics'||kind==='sources')&&expectedOwner!==null&&(actor.type!=='owner'||actor.id!==expectedOwner))throw new WorkbenchError(409,'当前登录身份已变化，请刷新并核对请求。','expected_owner_mismatch');
        const body=kind==='metrics'?await readMetricJson(req):await readJson(req),rawData=asData(body.data),declared=kind==='metrics'?normalizeMetricInputDeclarations(rawData,body.numericInputs):{data:rawData,inputs:{}},data=declared.data;
        const revision=body.expectedAccountRevision;
        if(kind==='metrics'&&(revision!==undefined||body.expectedMetricReferences!==undefined)&&(!expectedOwner||actor.type!=='owner'||actor.id!==expectedOwner))throw new WorkbenchError(409,'请以预览时的所有者身份重新核对。','expected_owner_mismatch');
        if(kind==='metrics'&&revision!==undefined&&(typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<1||typeof data.accountId!=='string'||!data.accountId))throw new WorkbenchError(400,'导入账号修订无效，请重新预览。','invalid_account_revision');
        const refs=body.expectedMetricReferences;
        if(kind==='metrics'&&refs!==undefined&&(revision===undefined||!Array.isArray(refs)||refs.length>100||refs.some((ref:any)=>!ref||typeof ref!=='object'||Array.isArray(ref)||Object.keys(ref).sort().join(',')!=='id,revision'||typeof ref.id!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(ref.id)||!Number.isSafeInteger(ref.revision)||ref.revision<1)||new Set(refs.map((ref:any)=>ref.id)).size!==refs.length))throw new WorkbenchError(400,'待核对指标修订无效，请重新预览。','invalid_metric_review_references');
        const metricRefs=kind==='metrics'&&Array.isArray(refs)?refs.map((ref:any)=>({kind:'metrics' as const,id:ref.id as string,revision:ref.revision as number})):[];
        const separate=body.allowSeparateSource;
        if(kind==='metrics'&&separate!==undefined&&(revision===undefined||!Array.isArray(refs)||typeof separate!=='boolean'||data.importFingerprintVersion!==2||typeof data.importSourceTextHash!=='string'||!/^[a-f0-9]{64}$/.test(data.importSourceTextHash)||!Number.isSafeInteger(data.importSourceRow)||Number(data.importSourceRow)<1||Number(data.importSourceRow)>1000||separate&&!refs.length))throw new WorkbenchError(400,'指标来源确认无效，请重新预览。','invalid_metric_import_source');
        const importSource=kind==='metrics'&&typeof separate==='boolean'?{accountId:data.accountId as string,sourceHash:data.importSourceTextHash as string,sourceRow:Number(data.importSourceRow),allowSeparate:separate,reviewIds:metricRefs.map(ref=>ref.id).sort()}:undefined;
        const options={idempotencyKey:req.headers.get('idempotency-key')||undefined,secrets:body.secrets,...(kind==='metrics'&&Object.keys(declared.inputs).length?{metricInputValues:declared.inputs,metricProofAccountRevision:revision as number}:{}),...(kind==='metrics'&&revision!==undefined?{expectedReferences:[{kind:'accounts' as const,id:data.accountId as string,revision:revision as number},...metricRefs],fingerprintContext:{expectedAccountRevision:revision,...(refs!==undefined?{expectedMetricReferences:refs}:{}),...(separate!==undefined?{allowSeparateSource:separate}:{})},...(importSource?{metricImportSource:importSource}:{})}:{})};
        if(kind==='articles'){const collected=await collectArticleRecord(actor,asData(body.data),options);return json(collected,collected.created?201:200);}
        const item=await createRecord(kind,data,actor,options);return json({item},201);
      }
      if(id&&path[3]==='history'&&method==='GET')return json({items:await getHistory(kind,id,actor)});
      if(id&&path.length===3&&method==='GET'){
        const expectedOwner=req.headers.get('x-workbench-expected-owner');if(kind==='tasks'&&expectedOwner!==null&&(actor.type!=='owner'||actor.id!==expectedOwner))throw new WorkbenchError(409,'当前登录身份已变化，请重新登录后核验任务。','expected_owner_mismatch');
        return json({item:await getRecord(kind,id,actor)});
      }
      if(id&&path.length===3&&method==='PATCH'){
        const expectedOwner=req.headers.get('x-workbench-expected-owner');if((kind==='variants'||kind==='articles'||kind==='topics')&&expectedOwner!==null&&(actor.type!=='owner'||actor.id!==expectedOwner))throw new WorkbenchError(409,'当前登录身份已变化，请重新登录后处理记录。','expected_owner_mismatch');
        const body=kind==='metrics'?await readMetricJson(req):await readJson(req);const item=await updateRecord(kind,id,asData(body.data),Number(body.revision),actor,{secrets:body.secrets});return json({item});
      }
      if(id&&path.length===3&&method==='DELETE'){
        const revision=Number(url.searchParams.get('revision')||req.headers.get('if-match')?.replaceAll('"',''));await deleteRecord(kind,id,revision,actor);return json({ok:true});
      }
    }
    throw new WorkbenchError(404,'工作台接口不存在。','not_found');
  }catch(error){return errorResponse(error);}
}
export const GET=withLocalFreezeHttp(handler);
export const POST=withLocalFreezeHttp(handler);
export const PATCH=withLocalFreezeHttp(handler);
export const DELETE=withLocalFreezeHttp(handler);
export const PUT=withLocalFreezeHttp(handler);
