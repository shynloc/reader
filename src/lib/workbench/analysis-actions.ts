import {createHash} from 'node:crypto';
import {z} from 'zod';
import {query} from '../db';
import {assertScope} from './auth';
import {createRecord,getRecord,validateRecordData} from './records';
import {ensureWorkbenchSchema} from './schema';
import {WorkbenchError} from './errors';
import {analysisActionTargets,analysisActionLabels,type AnalysisActionTarget} from './analysis-actions-shared';
import type {Actor,RecordData,RecordKind,WBRecord} from './types';

const id=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/);
export const analysisActionSchema=z.object({analysisId:id,revision:z.number().int().min(1),target:z.enum(analysisActionTargets),title:z.string().trim().min(1).max(1000),reason:z.string().trim().min(1).max(4000),content:z.string().max(60000).optional(),accountId:id.optional(),idempotencyKey:z.string().min(8).max(200)}).strict();
const kinds:Record<AnalysisActionTarget,'topics'|'projects'|'tasks'>={topic:'topics',project:'projects',task:'tasks'};
const pages={topic:'topics',project:'create',task:'publish'} as const;
const canonical=(value:unknown):string=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as RecordData)[key])).join(',')+'}':JSON.stringify(value);
const hash=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
const text=(value:unknown)=>typeof value==='string'?value:'';
const clone=(value:RecordData)=>JSON.parse(JSON.stringify(value)) as RecordData;

/** Exact source revisions and attribution; a historical analysis never adopts today's metrics implicitly. */
export async function deriveAnalysisAction(actor:Actor,input:unknown){
  const parsed=analysisActionSchema.safeParse(input);if(!parsed.success)throw new WorkbenchError(400,'请提供分析当前修订、目标、标题、理由和稳定幂等键。','analysis_action_invalid');
  const value=parsed.data,kind=kinds[value.target];assertScope(actor,'analyses:read');assertScope(actor,'metrics:read');assertScope(actor,kind+':write');await ensureWorkbenchSchema();
  const key='analysis-derive:'+hash(value.idempotencyKey),requestHash=hash(value),operation='records.create:'+kind;
  // Read only the caller's own creation receipt. This does not grant target/read or another actor's data.
  const cached=(await query<{result:WBRecord}>('SELECT result FROM wb_idempotency WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,operation,key])).rows[0]?.result;
  const response=(item:WBRecord,reused:boolean)=>({item,target:value.target,destination:{page:pages[value.target],id:item.id},reused,message:reused?'已复用这次分析行动，未重复创建。':'已创建'+analysisActionLabels[value.target]+'，保留分析修订与原始指标依据。'});
  if(cached){
    const proof=cached.data?.analysisDerivation as RecordData|undefined;
    if(cached.kind!==kind||proof?.requestHash!==requestHash)throw new WorkbenchError(409,'此幂等键已用于不同的分析行动，请核对原结果。','idempotency_conflict');
    return response(cached,true);
  }
  const analysis=await getRecord('analyses',value.analysisId,actor);
  if(analysis.revision!==value.revision)throw new WorkbenchError(409,'分析已有新修订，请重新打开并核对后再创建行动。','revision_conflict',{currentRevision:analysis.revision});
  const rawIds=analysis.data.metricIds;
  if(rawIds!==undefined&&(!Array.isArray(rawIds)||rawIds.length>500||rawIds.some(item=>!id.safeParse(item).success)))throw new WorkbenchError(400,'原分析的指标引用无效，请先更正分析。','analysis_metrics_invalid');
  const metricIds=[...new Set((rawIds||[]) as string[])],metrics:WBRecord[]=[];
  // Fetch only explicit references, never list current account snapshots as a replacement for missing history.
  for(const metricId of metricIds)metrics.push(await getRecord('metrics',metricId,actor));
  const evidence=analysis.data.metricEvidence as RecordData|undefined;
  let inputs=metrics.map(metric=>({id:metric.id,revision:metric.revision,data:clone(metric.data)})),basis=metricIds.length?'linked-at-action-unverified':'not-linked';
  if(evidence!==undefined){
    if(!evidence||evidence.version!==1||evidence.basis!=='analysis-input'||!Array.isArray(evidence.metrics)||evidence.metrics.length!==metricIds.length)throw new WorkbenchError(400,'原分析的指标输入快照格式或引用不完整，请先核对来源。','analysis_metric_evidence_invalid');
    const seen=new Set<string>();
    inputs=evidence.metrics.map((raw:unknown)=>{const item=raw as RecordData;if(!item||!metricIds.includes(text(item.id))||seen.has(text(item.id))||!Number.isInteger(item.revision)||Number(item.revision)<1||!item.data||typeof item.data!=='object'||Array.isArray(item.data))throw new WorkbenchError(400,'原分析的指标输入快照无效。','analysis_metric_evidence_invalid');seen.add(text(item.id));validateRecordData('metrics',item.data as RecordData);return {id:text(item.id),revision:Number(item.revision),data:clone(item.data as RecordData)};});
    basis=metricIds.length?'analysis-input':'not-linked';
  }
  const sourceAccounts=[...new Set([text(analysis.data.accountId),...inputs.map(metric=>text(metric.data.accountId))].filter(Boolean))];
  if(analysis.data.accountId&&inputs.some(metric=>metric.data.accountId!==analysis.data.accountId))throw new WorkbenchError(400,'原分析与指标账号不一致，请先核对来源。','reference_account_mismatch');
  if(value.accountId&&sourceAccounts.length&&!sourceAccounts.includes(value.accountId))throw new WorkbenchError(400,'行动账号必须来自原分析的账号关系，不能替换成其他账号。','reference_account_mismatch');
  const accountIds=value.accountId?[value.accountId]:sourceAccounts,accountId=accountIds.length===1?accountIds[0]:null;
  const snapshot={version:1,analysis:{id:analysis.id,revision:analysis.revision,createdAt:analysis.createdAt,updatedAt:analysis.updatedAt,data:clone(analysis.data)},metrics:inputs,metricsEvidence:basis,sourceAccountIds:sourceAccounts};
  const serialized=JSON.stringify(snapshot,null,2);if(Buffer.byteLength(serialized)>500_000)throw new WorkbenchError(413,'分析及指标依据过大，请拆分分析后再生成行动，不会静默丢弃来源。','analysis_snapshot_too_large');
  const noMetrics=!metricIds.length,content=value.content??text(analysis.data.body),contextTruncated=serialized.length>24000;
  const sourceDate=text(analysis.data.sourceDate||analysis.data.asOf||analysis.data.observedAt);
  const evidenceNote=noMetrics?'未逐条关联指标；沿用原分析历史正文，不借用今天账号最新数据。':basis==='analysis-input'?'沿用分析内保存的'+metricIds.length+'份原始输入快照，来源与精度按当时修订保留。':'原分析仅关联指标ID，未记录当时版本；以下仅冻结这些关联记录在本次行动时的快照，不能冒称原分析的原始输入。';
  const taskNotes='行动理由：'+value.reason+'\n\n执行要求：'+content+'\n\n来源分析：'+text(analysis.data.title)+' · 修订 '+analysis.revision+(sourceDate?' · 原分析业务／来源时间 '+sourceDate:'')+'\n'+evidenceNote;
  if(value.target==='task'&&taskNotes.length>20000)throw new WorkbenchError(400,'运营待办的理由和执行要求过长，请精简到20000字以内；原分析全文仍保留在来源快照。','analysis_task_notes_too_long');
  const context=[
    '用户行动理由（用户判断，不作为来源事实）：\n'+value.reason,
    '用户对下一步的要求：\n'+content,
    '来源边界：'+evidenceNote,
    '原分析与指标来源快照（分析结论与原始数据分别保留）：\n'+serialized.slice(0,24000)+(contextTruncated?'\n[上下文已节选，完整精确来源保留在analysisSnapshot，未展示部分不能当作已读取。]':''),
  ].join('\n\n');
  const common:RecordData={title:value.title,origin:'analysis-action',analysisId:analysis.id,analysisRevision:analysis.revision,metricIds,accountIds,...(accountId?{accountId}:{}),analysisReason:value.reason,analysisSnapshot:snapshot,analysisDerivation:{requestHash,target:value.target,contextTruncated,metricsEvidence:basis}};
  const data:RecordData=value.target==='topic'?{...common,source:'analysis',status:'pending',angle:content,recommendationReason:value.reason,sourceSnapshot:snapshot,articleIds:[]}:value.target==='project'?{...common,status:'draft',body:'',context,contextSnapshot:{...snapshot,reason:value.reason,instructions:content},...(accountId?{creationAccountId:accountId}:{})}:{...common,type:'operation',status:'pending',notes:taskNotes,description:context};
  // No nested transaction: createRecord checks these revisions inside its existing atomic write/receipt/audit transaction.
  const expectedReferences:Array<{id:string;kind:RecordKind;revision:number}>=[{id:analysis.id,kind:'analyses',revision:analysis.revision},...metrics.map(metric=>({id:metric.id,kind:'metrics' as const,revision:metric.revision}))];
  return response(await createRecord(kind,data,actor,{idempotencyKey:key,expectedReferences}),false);
}
