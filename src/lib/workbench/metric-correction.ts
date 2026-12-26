import {assertScope} from './auth';
import {WorkbenchError} from './errors';
import {getHistory,getRecord,revalidateMetricInputRecord,updateRecord} from './records';
import {metricCorrectionPatch} from './metric-correction-shared';
import type {Actor,RecordData} from './types';
import {normalizeMetricInputDeclarations} from './metric-input-proof';
import {createHash} from 'node:crypto';
import {canonical} from './idempotency-canonical';
import {query} from '../db';
import type {WBRecord} from './types';
import {ensureWorkbenchSchema} from './schema';

export async function correctMetric(actor:Actor,body:RecordData){
 assertScope(actor,'metrics:read');assertScope(actor,'metrics:write');
 if(typeof body.id!=='string'||typeof body.revision!=='number'||!Number.isInteger(body.revision)||body.revision<1)throw new WorkbenchError(400,'更正需要原记录和当前修订号。','revision_required');
 const key=body.idempotencyKey;if(key!==undefined&&(typeof key!=='string'||key.length<8||key.length>200))throw new WorkbenchError(400,'更正请求标识无效。','invalid_idempotency_key');
 const {idempotencyKey:_,...request}=body,fingerprint=createHash('sha256').update(canonical(request)).digest('hex');
 if(typeof key==='string'){await ensureWorkbenchSchema();const cached=(await query<{fingerprint:string;result:WBRecord}>('SELECT fingerprint,result FROM wb_idempotency WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,'metrics.correction:'+body.id,key])).rows[0];if(cached){if(cached.fingerprint!==fingerprint)throw new WorkbenchError(409,'此幂等键已用于不同更正。','idempotency_conflict');return {item:await revalidateMetricInputRecord(cached.result),message:'已有相同更正回执；此结果为当时修订，未再次执行。',reused:true};}}
 const current=await getRecord('metrics',body.id,actor);
 if(current.revision!==body.revision)throw new WorkbenchError(409,'指标已被其他操作更新，请先核对最新版本；当前编辑仍可保留。','revision_conflict',{currentRevision:current.revision});
 if(body.restoredFromRevision!==undefined&&!(await getHistory('metrics',body.id,actor)).some(row=>row.revision===body.restoredFromRevision))throw new WorkbenchError(400,'此历史修订不在当前可读取的最近100次记录中。','history_not_found');
 const rawData=body.data;if(!rawData||typeof rawData!=='object'||Array.isArray(rawData))throw new WorkbenchError(400,'请提供更正指标。','invalid_metric_correction');const dataObject=rawData as RecordData;if(!dataObject.values||typeof dataObject.values!=='object'||Array.isArray(dataObject.values))throw new WorkbenchError(400,'请提供更正指标。','invalid_metric_correction');
 const submittedValues=dataObject.values as RecordData,preserved=body.preserveValues??[];if(!Array.isArray(preserved)||preserved.length>200||preserved.some(item=>typeof item!=='string'||!item||item.length>100||['__proto__','constructor','prototype'].includes(item))||new Set(preserved).size!==preserved.length)throw new WorkbenchError(400,'沿用指标列表无效。','invalid_metric_correction');
 const currentValues=current.data.values&&typeof current.data.values==='object'&&!Array.isArray(current.data.values)?current.data.values as RecordData:current.data.metrics&&typeof current.data.metrics==='object'&&!Array.isArray(current.data.metrics)?current.data.metrics as RecordData:{},combined={...submittedValues};
 for(const name of preserved as string[]){if(Object.hasOwn(submittedValues,name)||!Object.hasOwn(currentValues,name))throw new WorkbenchError(400,'沿用指标须存在于当前修订且不能重复提交。','invalid_metric_correction');combined[name]=currentValues[name];}
 const normalized=normalizeMetricInputDeclarations({...rawData,values:combined},body.numericInputs),numericInputs=normalized.inputs,normalizedBody={...body,data:normalized.data},invalidatedKeys=Object.keys(submittedValues).filter(name=>!Object.hasOwn(numericInputs,name));
 if(Object.keys(numericInputs).length&&(!Number.isSafeInteger(body.expectedAccountRevision)||Number(body.expectedAccountRevision)<1))throw new WorkbenchError(400,'数字声明需要先核对账号修订。','invalid_metric_input_proof');
 let patch:RecordData;try{patch=metricCorrectionPatch(current.data,normalizedBody,current.revision,new Date().toISOString(),Object.keys(numericInputs).length>0);}catch(error){throw new WorkbenchError(400,(error as Error).message,'invalid_metric_correction');}
 const item=await updateRecord('metrics',current.id,patch,current.revision,actor,{allowMetricCorrection:true,metricInputInvalidatedKeys:invalidatedKeys,...(Object.keys(numericInputs).length?{metricInputValues:numericInputs,metricProofAccountRevision:body.expectedAccountRevision as number}:{}),...(typeof key==='string'?{metricCorrectionRequest:{key,fingerprint}}:{})});
 return {item,message:'原指标已更正，原始证据和历史修订仍可回看。'};
}
