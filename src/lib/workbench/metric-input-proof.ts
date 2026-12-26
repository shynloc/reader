import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import type {PoolClient} from 'pg';
import {canonical} from './idempotency-canonical';
import {normalizeMetricNumber} from './metric-import-numbers';
import {WorkbenchError} from './errors';
import type {Actor,RecordData} from './types';

export type MetricInputVerification={status:'verified';actorType:'owner'|'agent';actorId:string;decimalText:string;issuedRevision:number;accountRevision:number};
type Proof={version:1;installationId:string;recordId:string;key:string;generation:number;decimalText:string;value:number;contextHash:string;accountRevision:number;issuedRevision:number;actorType:'owner'|'agent';actorId:string;signature:string};
type ProofState={version:1;generations:Record<string,number>;entries:Record<string,Proof>};
const object=(value:unknown):value is RecordData=>!!value&&typeof value==='object'&&!Array.isArray(value);
const safeKey=(value:string)=>!!value&&value.length<=100&&!/[\u0000-\u001f\u007f]/.test(value)&&!['__proto__','constructor','prototype'].includes(value);
const baseFields=['accountId','platform','asOf','date','sourceDate','observedAt','period','window','periodFrom','periodTo','timezone','scope','level','scopeType','approximate','taskId','publicationTaskId','variantId','projectId','contentUrl','contentTitle','contentId','postId','externalContentId','contentAssociationKind','associationKind','associationId','source','sourceId','sourceAssetId','sourceAssetSha256'] as const;
const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
function contextHash(data:RecordData,key:string){const field=(value:unknown)=>object(value)?value[key]??null:null;return digest({fields:Object.fromEntries(baseFields.map(name=>[name,data[name]??null])),scope:field(data.metricScopes),unit:field(data.metricUnits),level:field(data.metricLevels),precision:field(data.metricPrecision)});}
function rootKey(installationId:string){const root=process.env.WB_MASTER_KEY||'';if(root.length<32)return null;return createHmac('sha256',createHash('sha256').update(root).digest()).update('reader/metric-input-proof/v1\0'+installationId).digest();}
function signature(unsigned:Omit<Proof,'signature'>,installationId:string){const key=rootKey(installationId);return key?createHmac('sha256',key).update(canonical(unsigned)).digest('hex'):null;}
const values=(data:RecordData)=>object(data.values)?data.values:object(data.metrics)?data.metrics:{};
export function normalizeMetricInputDeclarations(data:RecordData,requested:unknown):{data:RecordData;inputs:Record<string,string>}{
  const inputs:Record<string,string>={};if(requested===undefined)return {data,inputs};
  if(!object(requested)||Object.keys(requested).length>200||!object(data.values))throw new WorkbenchError(400,'数字原文声明无效。','invalid_metric_input_proof');
  const nextValues={...data.values};for(const [key,value]of Object.entries(requested)){
    if(!safeKey(key)||typeof value!=='string'||value.length>200||nextValues[key]!==value)throw new WorkbenchError(400,'数字原文必须作为该指标的唯一输入。','invalid_metric_input_proof');
    const normalized=normalizeMetricNumber(value);if(normalized.preserved||typeof normalized.value!=='number')throw new WorkbenchError(400,'数字原文不能无损保存，请保留文本。','invalid_metric_input_proof');inputs[key]=value;nextValues[key]=normalized.value;
  }
  return {data:{...data,values:nextValues},inputs};
}

/** The installation nonce is non-secret and is copied only with full DB snapshots. */
export async function metricProofInstallation(client:Pick<PoolClient,'query'>,create=false):Promise<string|null>{
  if(create){const id=randomUUID();await client.query("INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint,result) VALUES('system:metric-proof','installation','v1','metric-proof-installation-v1',$1::jsonb) ON CONFLICT DO NOTHING",[JSON.stringify({id})]);}
  const result=await client.query<{result:unknown}>("SELECT result FROM wb_idempotency WHERE actor_id='system:metric-proof' AND operation='installation' AND key='v1'");const id=object(result.rows[0]?.result)?result.rows[0].result.id:undefined;
  return typeof id==='string'&&/^[0-9a-f-]{36}$/.test(id)?id:null;
}
export function verifyMetricInputProofs(record:{id:string;revision:number;data:RecordData},installationId:string|null,accountRevision:number|null):Record<string,MetricInputVerification>{
  const state=record.data._metricInputProof;if(!installationId||!object(state)||state.version!==1||!object(state.entries)||!object(state.generations))return {};
  const verified:Record<string,MetricInputVerification>={};
  for(const [key,raw]of Object.entries(state.entries)){
    if(!safeKey(key)||!object(raw)||raw.version!==1||raw.key!==key||raw.recordId!==record.id||raw.installationId!==installationId||raw.accountRevision!==accountRevision||typeof accountRevision!=='number'||!Number.isSafeInteger(accountRevision)||accountRevision<1||typeof raw.generation!=='number'||!Number.isSafeInteger(raw.generation)||raw.generation<1||state.generations[key]!==raw.generation||typeof raw.issuedRevision!=='number'||!Number.isSafeInteger(raw.issuedRevision)||raw.issuedRevision<1||raw.issuedRevision>record.revision||(raw.actorType!=='owner'&&raw.actorType!=='agent')||typeof raw.actorId!=='string'||!raw.actorId||typeof raw.decimalText!=='string'||raw.decimalText.length>200||typeof raw.signature!=='string'||!/^[a-f0-9]{64}$/.test(raw.signature)||typeof raw.value!=='number'||raw.value!==values(record.data)[key]||raw.contextHash!==contextHash(record.data,key))continue;
    const parsed=normalizeMetricNumber(raw.decimalText);if(parsed.preserved||typeof parsed.value!=='number'||parsed.value!==raw.value)continue;
    const {signature:provided,...unsigned}=raw as Proof,expected=signature(unsigned,installationId);if(!expected||!timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(provided,'hex')))continue;
    verified[key]={status:'verified',actorType:raw.actorType,actorId:raw.actorId,decimalText:raw.decimalText,issuedRevision:raw.issuedRevision,accountRevision};
  }
  return verified;
}
export function updateMetricInputProofs(recordId:string,revision:number,previous:RecordData,next:RecordData,actor:Actor,installationId:string|null,accountRevision:number|null,inputs:Record<string,string>,invalidatedKeys:Set<string>|'all'):RecordData|undefined{
  const prior=object(previous._metricInputProof)&&previous._metricInputProof.version===1?previous._metricInputProof:null,oldGenerations=object(prior?.generations)?prior.generations:{},oldEntries=object(prior?.entries)?prior.entries:{},generations:Record<string,number>={},entries:Record<string,Proof>={};
  for(const [key,generation]of Object.entries(oldGenerations))if(safeKey(key)&&Number.isSafeInteger(generation)&&Number(generation)>=1&&Number(generation)<Number.MAX_SAFE_INTEGER)generations[key]=Number(generation);
  for(const [key,entry]of Object.entries(oldEntries)){if(!generations[key])continue;if(object(entry)&&contextHash(previous,key)===contextHash(next,key)&&values(previous)[key]===values(next)[key]&&invalidatedKeys!=='all'&&!invalidatedKeys.has(key))entries[key]=entry as Proof;}
  for(const [key,text]of Object.entries(inputs)){
    if(!installationId||!rootKey(installationId))throw new WorkbenchError(503,'当前无法签发输入无损证明；数值仍可按未核实保存。','metric_proof_key_unavailable');if(typeof accountRevision!=='number'||!Number.isSafeInteger(accountRevision)||accountRevision<1)throw new WorkbenchError(409,'账号修订无法核验，请重新读取。','revision_conflict');
    const parsed=normalizeMetricNumber(text);if(!safeKey(key)||typeof text!=='string'||text.length>200||parsed.preserved||typeof parsed.value!=='number'||parsed.value!==values(next)[key])throw new WorkbenchError(400,'数字原文无法无损保存或与指标值不一致。','invalid_metric_input_proof');
    const generation=(generations[key]||0)+1;generations[key]=generation;
    const unsigned:Omit<Proof,'signature'>={version:1,installationId,recordId,key,generation,decimalText:text,value:parsed.value,contextHash:contextHash(next,key),accountRevision,issuedRevision:revision,actorType:actor.type,actorId:actor.id};const signed=signature(unsigned,installationId);if(!signed)throw new WorkbenchError(503,'当前无法签发输入无损证明。','metric_proof_key_unavailable');entries[key]={...unsigned,signature:signed};
  }
  return Object.keys(generations).length||Object.keys(entries).length?{version:1,generations,entries} satisfies ProofState:undefined;
}
