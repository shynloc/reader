import {metricDateInfo} from './metrics-date';
import {isCalendarDate,isCalendarTimezone} from './calendar-dates';
import {normalizeMetricNumber,parseMetricJSONLossless} from './metric-import-numbers';

type Data=Record<string,any>;
export type MetricEditValue={key:string;value:string;type:'number'|'text'|'unknown'|'json';precision:string;scope:string;unit:string;level:string};
export const metricEditableFields=['accountId','asOf','observedAt','period','periodFrom','periodTo','timezone','scope','source','note','precisionNote','values','metricPrecision','metricScopes','metricUnits','metricLevels','approximate','taskId','variantId','projectId','contentUrl','contentTitle'] as const;
const obj=(value:unknown):value is Data=>!!value&&typeof value==='object'&&!Array.isArray(value);
const plain=(value:unknown)=>typeof value==='string'?value:'';
const invalid=(message:string):never=>{throw new Error(message);};
const badKey=(key:string)=>['__proto__','constructor','prototype'].includes(key);

export function metricEditRows(data:Data):MetricEditValue[]{
 const values=obj(data.values)?data.values:obj(data.metrics)?data.metrics:{};
 return Object.entries(values).map(([key,value])=>({key,value:value==null?'':typeof value==='object'?JSON.stringify(value):String(value),type:value==null?'unknown':typeof value==='number'?'number':typeof value==='object'||typeof value==='boolean'?'json':'text',precision:plain(data.metricPrecision?.[key]),scope:plain(data.metricScopes?.[key]),unit:plain(data.metricUnits?.[key]),level:plain(data.metricLevels?.[key])}));
}
export function editedMetricValues(rows:MetricEditValue[]){
 const values:Data={},metricPrecision:Data={},metricScopes:Data={},metricUnits:Data={},metricLevels:Data={};
 for(const row of rows){
  const key=row.key.trim();if(!key||key.length>100||badKey(key)||Object.hasOwn(values,key))invalid('指标名不能为空、重复或使用保留名称。');
  let value:unknown;
  if(row.type==='unknown')value=null;
  else if(row.type==='number'){
   if(!row.value.trim()||!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(row.value.trim()))invalid('数值需要完整数字；未知请选择“未提供”，24.6K请选择文本。');
   const parsed=normalizeMetricNumber(row.value);if(parsed.preserved||typeof parsed.value!=='number')invalid('数值无法无损保存，请保留为原始文本。');value=parsed.value;
  }else if(row.type==='json'){try{const parsed=parseMetricJSONLossless(row.value);if(parsed.preservedNumbers.length)invalid('结构化指标含无法无损保存的数字，请改为字符串。');value=parsed.value;}catch(error){invalid(error instanceof Error&&/无法无损保存/.test(error.message)?error.message:'结构化指标需要有效且无重复字段的 JSON。');}}
  else value=row.value;
  values[key]=value;if(row.precision)metricPrecision[key]=row.precision;if(row.scope)metricScopes[key]=row.scope;if(row.unit)metricUnits[key]=row.unit;if(row.level)metricLevels[key]=row.level;
 }
 return {values,metricPrecision,metricScopes,metricUnits,metricLevels};
}

/** Only explicit corrections are mutable; original imports, screenshots and hashes remain evidence. */
export function metricCorrectionPatch(current:Data,input:unknown,revision:number,at:string,allowAttestationOnly=false):Data{
 if(!obj(input)||!obj(input.data))invalid('请提供更正内容。');
 const payload=input as Data,data=payload.data as Data,reason=plain(payload.reason).trim();
 if(payload.numericTokens!==undefined)invalid('更正数字证据暂不支持；数值保留为未核实。');
 if(!reason||reason.length>2000)invalid('请填写1至2000字的更正说明。');
 if(Object.keys(data).some(key=>!metricEditableFields.includes(key as any)))invalid('更正接口不能改写原始证据或其他内部字段。');
 if(typeof data.accountId!=='string'||!data.accountId)invalid('请选择实际账号。');
 const patch:Data={...data};
 if(Object.hasOwn(data,'asOf')){
  if(data.asOf!==null&&data.asOf!==''&&!isCalendarDate(data.asOf))invalid('业务日期需要有效 YYYY-MM-DD。');
  patch.asOf=data.asOf||null;
  // Explicitly clearing the business day must not silently reveal a legacy alias.
  if(!patch.asOf){patch.date=null;patch.sourceDate=null;}
 }
 if(Object.hasOwn(data,'observedAt')){
  if(data.observedAt!==null&&data.observedAt!==''&&metricDateInfo({observedAt:data.observedAt}).kind!=='observation')invalid('观测时间需要有效日期或带时区的 ISO 时间。');
  patch.observedAt=data.observedAt||null;
 }
 const effective={...current,...patch};
 const periodEdited=Object.hasOwn(data,'periodFrom')||Object.hasOwn(data,'periodTo');
 const from=effective.periodFrom?metricDateInfo({asOf:effective.periodFrom}):null,to=effective.periodTo?metricDateInfo({asOf:effective.periodTo}):null;
 if(periodEdited){
  if(from&&from.kind!=='business'||to&&to.kind!=='business')invalid('统计周期起止需要有效日期或完整原始时间。');
  if(from?.date&&to?.date&&from.date>to.date)invalid('统计周期结束不能早于开始。');
 }
 if(data.timezone!==undefined&&(typeof data.timezone!=='string'||data.timezone&&!isCalendarTimezone(data.timezone)))invalid('请填写有效 IANA 时区。');
 for(const field of ['period','scope','source','note','precisionNote','contentTitle'])if(data[field]!==undefined&&(typeof data[field]!=='string'||data[field].length>(field==='note'?20000:2000)))invalid('说明字段类型或长度无效。');
 if(!obj(data.values)||!Object.keys(data.values).length||Object.keys(data.values).length>200||JSON.stringify(data.values).length>100000)invalid('请提供1至200个指标，合计不超过100KB。');
 function finite(value:unknown,depth=0):void{
  if(depth>12)invalid('结构化指标层级过深。');
  if(typeof value==='number'&&(!Number.isFinite(value)||Math.abs(value)>Number.MAX_SAFE_INTEGER))invalid('指标数值超出可靠精度。');
  if(obj(value))for(const [key,nested]of Object.entries(value)){if(badKey(key))invalid('指标不能包含保留名称。');finite(nested,depth+1);}else if(Array.isArray(value))value.forEach(item=>finite(item,depth+1));
 }
 finite(data.values);
 for(const field of ['metricPrecision','metricScopes','metricUnits','metricLevels']){
  const map=data[field];if(map===undefined)continue;if(!obj(map)||Object.keys(map).length>200)invalid('指标口径与精度映射无效。');
  for(const [key,value]of Object.entries(map)){const label=typeof value==='string'?value:invalid('指标口径与精度映射无效。');if(badKey(key)||label.length>2000)invalid('指标口径与精度映射无效。');if(field==='metricPrecision'&&!['exact','approximate','unknown'].includes(label))invalid('指标精度需要精确、近似或未知。');if(field==='metricLevels'&&!['account','content','unknown'].includes(label))invalid('指标层级无效。');}
 }
 if(data.approximate!==undefined&&typeof data.approximate!=='boolean')invalid('近似标记需要布尔值。');
 if(data.contentUrl!==undefined&&typeof data.contentUrl!=='string')invalid('内容链接需要有效 http/https 地址。');
 if(data.contentUrl){let url:URL;try{url=new URL(data.contentUrl);}catch{invalid('内容链接需要有效 http/https 地址。');}if(!['http:','https:'].includes(url!.protocol)||url!.username||url!.password)invalid('内容链接需要不含凭据的 http/https 地址。');}
 const restored=payload.restoredFromRevision;
 if(restored!==undefined&&(!Number.isInteger(restored)||restored<1||restored>revision))invalid('历史修订标识无效。');
 const changedFields=Object.keys(patch).filter(key=>JSON.stringify(current[key])!==JSON.stringify(patch[key]));
 if(!changedFields.length&&!allowAttestationOnly)invalid('尚未修改指标或说明，无需创建相同修订。');
 return {...patch,correction:{reason,fromRevision:revision,changedFields,at,...(restored!==undefined?{loadedFromRevision:restored}:{})}};
}
