import type {RecordData} from './types';
import {metricDateInfo,metricImportDates} from './metrics-date';
import {resolveMetricImportAccount,type MetricImportAccount} from './metric-import-account';
import {metricImportPlatform} from './metric-import-account';
import {normalizeMetricNumber,parseMetricJSONLossless} from './metric-import-numbers';
import {comparableMetricNames} from './metric-comparison';
const text=(v:unknown)=>typeof v==='string'?v:v==null?'':String(v);
export function decodeMetricImportBytes(bytes:ArrayBuffer){try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw new Error('文件不是有效的 UTF-8，请另存为 UTF-8 后重新导入。');}}

export type MetricPreview={row:number;data:RecordData;accountRevision?:number;error?:string;duplicate?:boolean;sameRecord?:boolean;fingerprint?:string;requestKey?:string;legacyReview?:boolean;sourceReview?:boolean;reviewReason?:string;legacyCandidates?:Array<{id?:string;revision?:number;data:RecordData;source?:'file'}>;reviewReferences?:Array<{id:string;revision:number}>;reviewUnverifiable?:boolean;numberWarnings?:string[];unknownFields?:string[];numericInputs?:Record<string,string>};
export const metricImportInputDeclaration=(row:MetricPreview)=>{const entries=Object.entries(row.numericInputs||{}),accepted=entries.filter(([key,token])=>!!key.trim()&&key.length<=100&&!/[\u0000-\u001f\u007f]/.test(key)&&!['__proto__','constructor','prototype'].includes(key)&&token.length<=200),inputs=Object.fromEntries(accepted.slice(0,200));return {inputs,excluded:entries.map(([key])=>key).filter(key=>!Object.hasOwn(inputs,key))};};
export function metricImportRequestBody(row:MetricPreview,declareInputs:boolean){const inputs=metricImportInputDeclaration(row).inputs,hasNumericInputs=declareInputs&&Object.keys(inputs).length>0,numericInputs=hasNumericInputs?inputs:{},data=hasNumericInputs?{...row.data,values:{...(row.data.values as Record<string,unknown>),...numericInputs}}:row.data;return {data,...(hasNumericInputs?{numericInputs}:{}),expectedAccountRevision:row.accountRevision,expectedMetricReferences:row.reviewReferences||[],allowSeparateSource:row.sourceReview===true};}
const stableJson=(value:unknown)=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v);
const digest=async(value:unknown)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(stableJson(value))))).map(x=>x.toString(16).padStart(2,'0')).join('');
const textDigest=async(value:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))).map(x=>x.toString(16).padStart(2,'0')).join('');
function parseCSV(content:string):RecordData[]{
  const rows:string[][]=[];let row:string[]=[],cell='',quoted=false,closed=false;
  for(let i=0;i<content.length;i++){const c=content[i];if(c==='"'){if(quoted&&content[i+1]==='"'){cell+='"';i++;}else if(quoted){quoted=false;closed=true;}else if(!cell&&!closed)quoted=true;else throw new Error('CSV 引号只能位于字段开头。');}
    else if(c===','&&!quoted){row.push(cell);cell='';closed=false;}else if((c==='\n'||c==='\r')&&!quoted){if(c==='\r'&&content[i+1]==='\n')i++;row.push(cell);if(row.some(x=>x.trim()))rows.push(row);row=[];cell='';closed=false;}else if(closed&&!quoted)throw new Error('CSV 引号闭合后只能使用逗号或换行。');else cell+=c;}
  if(quoted)throw new Error('CSV 存在未闭合引号。');row.push(cell);if(row.some(x=>x.trim()))rows.push(row);
  if(rows.length<2)throw new Error('CSV 需要表头和至少一条数据。');
  const aliases:Record<string,string>={'账号':'account','账号ID':'accountId','账号名':'accountName','平台':'platform','账号handle':'handle','日期':'asOf','业务日期':'asOf','统计周期':'period','口径':'scope','来源':'source','备注':'note','粉丝':'followers','粉丝数':'followers','认证粉丝':'verifiedFollowers','浏览量':'views','曝光':'views','点赞':'likes','评论':'comments','分享':'shares','收入':'revenue','收益':'revenue'};
  const headers=rows[0].map((v,i)=>{const h=v.replace(/^\uFEFF/,'').trim();if(!h)throw new Error('CSV 第 '+(i+1)+' 列缺少名称。');if(['__proto__','prototype','constructor'].includes(h))throw new Error('CSV 字段名无效：'+h);return Object.hasOwn(aliases,h)?aliases[h]:h;});
  if(new Set(headers).size!==headers.length)throw new Error('CSV 表头有重复字段。');
  return rows.slice(1).map((values,index)=>{if(values.length!==headers.length)throw new Error('CSV 第 '+(index+2)+' 行列数与表头不一致。');return Object.fromEntries(headers.map((h,i)=>[h,values[i]]));});
}
const metaFields=new Set(['id','kind','revision','createdAt','updatedAt','accountId','account','accountName','handle','platform','asOf','date','observedAt','sourceDate','period','periodFrom','periodTo','window','timezone','scope','source','note','origin','historical','precisionNote','approximate','metricPrecision','metricScopes','metricUnits','metricLevels','level','scopeType','taskId','publicationTaskId','variantId','projectId','contentUrl','contentTitle','contentId','postId','externalContentId','contentAssociationKind','associationKind','associationId','sourceId','sourceRecordId','sourceAssetId','sourceAssetSha256','modelId','values','metrics','rawSource','sourceNumberTokens','sourceNumberTokensBasis','priorSourceNumberTokens','importFingerprint','importFingerprintVersion','importSourceTextHash','importSourceRow','importedFrom','sourceRow','secretsConfigured','_metricInputProof']);
const legacyMetaFields=new Set(['id','kind','revision','createdAt','updatedAt','accountId','account','accountName','handle','platform','asOf','date','observedAt','sourceDate','period','periodFrom','periodTo','scope','source','note','origin','historical','precisionNote','approximate','metricPrecision','metricScopes','values','metrics','rawSource','importFingerprint','importedFrom','sourceRow','secretsConfigured']);
const mapFields=['metricPrecision','metricScopes','metricUnits','metricLevels'] as const;
const semanticFields=['date','observedAt','sourceDate','periodFrom','periodTo','window','timezone','level','scopeType','metricPrecision','metricScopes','metricUnits','metricLevels','approximate','precisionNote','taskId','publicationTaskId','variantId','projectId','contentUrl','contentTitle','contentId','postId','externalContentId','contentAssociationKind','associationKind','associationId','sourceId','sourceRecordId','sourceAssetId','sourceAssetSha256','modelId','note'] as const;
const sourceMetaFields=['id','kind','revision','createdAt','updatedAt','origin','historical','sourceRow','importedFrom','secretsConfigured'] as const;
function valueAt(root:unknown,path:Array<string|number>){let value:any=root;for(const part of path){if(value===null||typeof value!=='object'||!Object.hasOwn(value,part))return undefined;value=value[part];}return value;}
function reportedTokens(base:RecordData,errors:string[],field:'sourceNumberTokens'|'priorSourceNumberTokens'='sourceNumberTokens'){
  if(base[field]===undefined)return [] as Array<{path:Array<string|number>;token:string}>;
  if(!Array.isArray(base[field])||base[field].length>1000){errors.push('来源数字 token 记录无效');return [];}
  const result:Array<{path:Array<string|number>;token:string}>=[];
  for(const item of base[field]){
    if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).sort().join(',')!=='path,token'||!Array.isArray(item.path)||item.path.length>256||item.path.some((part:unknown)=>typeof part!=='string'&&(!Number.isSafeInteger(part)||Number(part)<0))||typeof item.token!=='string'||!/^-(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$|^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(item.token)||!normalizeMetricNumber(item.token).preserved){errors.push('来源数字 token 无法与所附原始字段核对');return [];}
    let evidence:unknown=base.rawSource,matched=false;for(let depth=0;depth<(field==='priorSourceNumberTokens'?64:1)&&evidence&&typeof evidence==='object';depth++){if(valueAt(evidence,item.path)===item.token){matched=true;break;}evidence=(evidence as RecordData).rawSource;}
    if(!matched){errors.push('来源数字 token 无法与所附原始字段核对');return [];}
    result.push({path:item.path,token:item.token});
  }
  return result;
}
export async function parseMetricFile(content:string,filename:string,accounts:MetricImportAccount[],existing:{id?:string;revision?:number;data:RecordData}[],defaultAccount=''):Promise<MetricPreview[]>{
  let raw:unknown,legacyRaw:unknown,sourceTokens:Array<{path:Array<string|number>;token:string}>=[],numberTokens:Array<{path:Array<string|number>;token:string}>=[],prefix:Array<string|number>=[],wrappedSingle=false;
  if(filename.toLowerCase().endsWith('.csv'))raw=parseCSV(content);
  else{const parsedResult=parseMetricJSONLossless(content.replace(/^\uFEFF/,''));const parsed=parsedResult.value as any;sourceTokens=parsedResult.preservedNumbers;numberTokens=parsedResult.numberTokens;
    if(Array.isArray(parsed))raw=parsed;
    else if(parsed&&typeof parsed==='object'&&Array.isArray(parsed.records?.metrics)){raw=parsed.records.metrics;prefix=['records','metrics'];}
    else if(parsed&&typeof parsed==='object'&&Array.isArray(parsed.metrics)){raw=parsed.metrics;prefix=['metrics'];}
    else if(parsed&&typeof parsed==='object'&&Array.isArray(parsed.items)){raw=parsed.items;prefix=['items'];}
    else if(parsed&&typeof parsed==='object'&&(parsed.kind==='metrics'||parsed.accountId)){raw=[parsed];wrappedSingle=true;}
    else raw=null;
    // Only reconstruct the old lossy representation to identify possible v1
    // collisions. Never use it for the imported values or source evidence.
    const legacyParsed=JSON.parse(content.replace(/^\uFEFF/,''));legacyRaw=wrappedSingle?[legacyParsed]:prefix.reduce((value:any,key)=>value?.[key],legacyParsed);
  }
  if(!Array.isArray(raw)||!raw.length)throw new Error('文件需要指标数组、{metrics:[…]} 或工作台备份中的 records.metrics。');
  if(raw.length>1000)throw new Error('一次最多预览 1000 条记录，请拆分文件。');
  const sourceTextHash=await textDigest(content),known=new Map<string,Array<{id?:string;revision?:number;data:RecordData}>>(),seen=new Map<string,MetricPreview>();
  for(const row of existing)if(row.data.importFingerprintVersion===2&&typeof row.data.importFingerprint==='string'){const group=known.get(row.data.importFingerprint)||[];group.push({id:row.id,revision:row.revision,data:row.data});known.set(row.data.importFingerprint,group);}
  const numericTokensByPath=new Map(numberTokens.map(item=>[stableJson(item.path),item.token]));
  const results:MetricPreview[]=await Promise.all(raw.map(async(value,index)=>{
    const base=value?.kind==='metrics'?value.data:value;
    if(!base||typeof base!=='object'||Array.isArray(base))return {row:index+1,data:{},error:'这一行不是指标对象'};
    const original=structuredClone(base) as RecordData,errors:string[]=[],numberWarnings:string[]=[];
    const {account,identity,error:accountError}=resolveMetricImportAccount(base,accounts,defaultAccount);
    if(accountError)errors.push(accountError);
    if(base.source!==undefined&&base.source!==null&&base.source!==''&&typeof base.source!=='string')errors.push('source 必须为文本，不能将结构化来源强制转换为字符串');
    const dates=metricImportDates(base),asOf=dates.info.kind==='business'?dates.info.value:'';
    if(dates.error)errors.push(dates.error);
    const dateValues=['asOf','date','sourceDate'].filter(key=>base[key]!==undefined&&base[key]!==null&&base[key]!=='').map(key=>metricDateInfo({[key]:base[key]}));
    if(dateValues.some(date=>date.kind==='invalid'))errors.push('存在无效的业务日期字段');
    if(new Set(dateValues.map(date=>date.date).filter(Boolean)).size>1)errors.push('业务日期字段相互冲突，请核对');
    if(base.observedAt!==undefined&&base.observedAt!==null&&base.observedAt!==''&&metricDateInfo({observedAt:base.observedAt}).kind==='invalid')errors.push('观测时间无效，请核对');
    const cleaned={...base};delete cleaned.sourceNumberTokens;delete cleaned.sourceNumberTokensBasis;delete cleaned.priorSourceNumberTokens;delete cleaned.importSourceTextHash;delete cleaned.importSourceRow;delete cleaned._metricInputProof;
    for(const field of mapFields){
      const rawMap=cleaned[field];if(typeof rawMap==='string'&&rawMap.trim()){try{cleaned[field]=JSON.parse(rawMap);}catch{errors.push(field+' 必须是有效 JSON 对象');}}
      const map=cleaned[field];if(map===undefined||map===null||map==='')continue;
      if(!map||typeof map!=='object'||Array.isArray(map)){errors.push(field+' 必须是对象');continue;}
      for(const [key,label] of Object.entries(map)){if(['__proto__','prototype','constructor'].includes(key)||typeof label!=='string'||label.length>2000||field==='metricPrecision'&&!['exact','approximate','unknown'].includes(label)||field==='metricLevels'&&!['account','content','unknown'].includes(label)){errors.push(field+' 包含无效字段或标记');break;}}
    }
    if(typeof cleaned.approximate==='string'){const value=cleaned.approximate.trim().toLowerCase();if(value==='true'||value==='false')cleaned.approximate=value==='true';else if(value)errors.push('approximate 必须为 true 或 false');else delete cleaned.approximate;}
    else if(cleaned.approximate!==undefined&&cleaned.approximate!==null&&typeof cleaned.approximate!=='boolean')errors.push('approximate 必须为 true 或 false');
    const inputValues=base.values||base.metrics||Object.fromEntries(Object.entries(base).filter(([key])=>!metaFields.has(key)));
    const unknownFields=!base.values&&!base.metrics&&inputValues&&typeof inputValues==='object'&&!Array.isArray(inputValues)?Object.keys(inputValues).filter(key=>!Object.hasOwn(comparableMetricNames,key)):[];
    if(!inputValues||typeof inputValues!=='object'||Array.isArray(inputValues))errors.push('values / metrics 必须为对象');
    const values:RecordData={},numericInputs:Record<string,string>={},rootPath=wrappedSingle?[]:[...prefix,index],valuePath=[...rootPath,...(value?.kind==='metrics'?['data']:[]),...(base.values?['values']:base.metrics?['metrics']:[])];
    for(const [key,value]of Object.entries(inputValues||{})){if(['__proto__','prototype','constructor'].includes(key)){errors.push('指标字段名无效：'+key);continue;}if(value===undefined||typeof value==='string'&&!value.trim())continue;if(value===null){values[key]=null;continue;}const normalized=normalizeMetricNumber(value);values[key]=normalized.value;if(!normalized.preserved&&typeof normalized.value==='number'){const token=typeof value==='string'?value:numericTokensByPath.get(stableJson([...valuePath,key]));if(token!==undefined)numericInputs[key]=token;}if(normalized.preserved)numberWarnings.push(key+' 原始数值已保留为文本，未参与精确计算。');}
    if(base.origin==='metric-import'&&base.importFingerprintVersion!==2){
      const evidence=base.rawSource&&typeof base.rawSource==='object'&&!Array.isArray(base.rawSource)?base.rawSource as RecordData:{},sourceValues=evidence.values||evidence.metrics||evidence;
      const precision=cleaned.metricPrecision&&typeof cleaned.metricPrecision==='object'&&!Array.isArray(cleaned.metricPrecision)?{...cleaned.metricPrecision}:{};
      for(const [key,value] of Object.entries(values))if(typeof value==='number'){
        const original=sourceValues&&typeof sourceValues==='object'?(sourceValues as RecordData)[key]:undefined,normalized=normalizeMetricNumber(original);
        if(!(typeof original==='string'&&!normalized.preserved&&normalized.value===value)&&precision[key]!=='approximate'&&precision[key]!=='unknown'){precision[key]='unknown';numberWarnings.push(key+' 来自旧版导入，原始数字 token 无法独立核验，精度标为未知。');}
      }
      if(Object.keys(precision).length)cleaned.metricPrecision=precision;
    }
    if(!Object.keys(values).length)errors.push('没有可导入的指标值');
    const tokensInRow=sourceTokens.filter(item=>rootPath.every((part,i)=>item.path[i]===part)).map(item=>({path:item.path.slice(rootPath.length),token:item.token}));
    if(value?.kind==='metrics'&&tokensInRow.some(item=>item.path[0]!=='data'))errors.push('记录外层含无法无损表示的数字，请将该数字改为字符串后重新导入');
    const currentTokens=tokensInRow.filter(item=>value?.kind!=='metrics'||item.path[0]==='data').map(item=>({path:value?.kind==='metrics'?item.path.slice(1):item.path,token:item.token}));
    const claimed=reportedTokens(base,errors),prior=reportedTokens(base,errors,'priorSourceNumberTokens'),matching=claimed.filter(item=>valueAt(base,item.path)===item.token),historical=[...claimed.filter(item=>valueAt(base,item.path)!==item.token),...prior];
    const rowTokens=[...currentTokens,...matching.filter(item=>!currentTokens.some(current=>stableJson(current.path)===stableJson(item.path)))];
    if(claimed.length||prior.length)numberWarnings.push('文件附带的历史数字 token 已对照所附原始字段；原始文件本身未独立核验。');
    const data={...cleaned,...dates.patch,accountId:account?.id||identity,values,source:text(base.source).trim()||filename,origin:'metric-import',rawSource:original,...(rowTokens.length?{sourceNumberTokens:rowTokens,sourceNumberTokensBasis:matching.length?'includes-reported-history':'current-file'}:{}),...(historical.length?{priorSourceNumberTokens:historical}:{}),importedFrom:filename,importSourceTextHash:sourceTextHash,importSourceRow:index+1};
    const dimensions=Object.fromEntries(semanticFields.filter(key=>data[key]!==undefined&&data[key]!==null&&data[key]!=='').map(key=>[key,data[key]]));
    const extraEvidence=base.values||base.metrics?Object.fromEntries(Object.entries(base).filter(([key])=>!metaFields.has(key))):{};
    const sourceMetadata=Object.fromEntries(sourceMetaFields.filter(key=>base[key]!==undefined&&base[key]!==null&&base[key]!=='').map(key=>[key,base[key]]));
    const fingerprint='v2:'+await digest({accountId:data.accountId,platform:metricImportPlatform(text(base.platform)||text(account?.data.platform))||'',asOf,dateBasis:dates.info.kind,period:data.period||'',scope:data.scope||'',source:data.source,values,dimensions,...(Object.keys(extraEvidence).length?{extraEvidence}:{}),...(Object.keys(sourceMetadata).length?{sourceMetadata}:{}),...(base.rawSource!==undefined?{priorEvidence:base.rawSource}:{}),...(rowTokens.length?{sourceNumberTokens:rowTokens}:{})});
    const legacyValue=Array.isArray(legacyRaw)?legacyRaw[index]:value,legacyOriginal=legacyValue?.kind==='metrics'?legacyValue.data:legacyValue;
    const legacyBase=filename.toLowerCase().endsWith('.csv')?Object.fromEntries(Object.entries(legacyOriginal||{}).map(([key,value])=>[key,typeof value==='string'?value.trim():value])):legacyOriginal;
    const legacyInput=legacyBase?.values||legacyBase?.metrics||Object.fromEntries(Object.entries(legacyBase||{}).filter(([key])=>!legacyMetaFields.has(key)));
    const legacyValues=Object.fromEntries(Object.entries(legacyInput||{}).filter(([,value])=>value!==''&&value!==null&&value!==undefined).map(([key,value])=>[key,typeof value==='string'&&/^-?(?:\d+\.?\d*|\.\d+)$/.test(value.trim())?Number(value):value]));
    const legacyFingerprint=await digest({accountId:data.accountId,asOf,...(dates.info.kind==='observation'?{observedAt:dates.info.value,dateBasis:'observation'}:{}),period:legacyBase?.period||'',scope:legacyBase?.scope||'',source:text(legacyBase?.source)||filename,values:legacyValues});
    const sourceId=value?.kind==='metrics'&&typeof value.id==='string'?value.id:'',sameId=sourceId?existing.find(row=>row.id===sourceId):undefined;
    const sameRecord=!!sameId&&await digest(sameId.data)===await digest(base);
    const candidates:typeof existing=[];
    for(const row of existing){
      let candidate=false;
      if(sameId&&!sameRecord&&row===sameId)candidate=true;
      else if(row.data.importFingerprintVersion!==2){
        if(row.data.importFingerprint)candidate=row.data.importFingerprint===legacyFingerprint;
        else{
          const oldDate=metricDateInfo(row.data),oldValues=row.data.values||row.data.metrics;
          const sameDate=oldDate.kind==='missing'||oldDate.kind==='invalid'||!!oldDate.date&&oldDate.date===dates.info.date;
          if(row.data.accountId===data.accountId&&sameDate&&!!oldValues&&typeof oldValues==='object'&&!Array.isArray(oldValues)){
            const normalizedOld=Object.fromEntries(Object.entries(oldValues).map(([key,value])=>[key,normalizeMetricNumber(value).value]));
            const shared=Object.keys(values).filter(key=>Object.hasOwn(normalizedOld,key));
            candidate=shared.length>0&&shared.every(key=>stableJson(normalizedOld[key])===stableJson(values[key])||typeof normalizedOld[key]==='number'&&typeof values[key]==='string'&&normalizeMetricNumber(values[key]).preserved&&Number(values[key])===normalizedOld[key]);
          }
        }
      }
      if(candidate){candidates.push(row);if(candidates.length>100)break;}
    }
    const legacyCandidates=candidates.map(row=>({id:row.id,revision:row.revision,data:row.data}));
    const finalData={...data,importFingerprint:fingerprint,importFingerprintVersion:2};
    const accountRevision=account?.revision;
    return {row:index+1,data:finalData,accountRevision,error:errors.join('；')||undefined,duplicate:false,fingerprint,legacyReview:legacyCandidates.length>0,reviewReason:legacyCandidates.length?'旧记录可能重复，或相同 ID 的已有记录已变化；请核对。':undefined,legacyCandidates,numberWarnings,unknownFields,numericInputs,sameRecord};
  }));
  for(const row of results){
    if(row.error||!row.fingerprint)continue;
    const prior=seen.get(row.fingerprint),matches=(known.get(row.fingerprint)||[]).slice(0,101);
    const sourceCandidates=existing.filter(match=>match.data.importSourceTextHash===sourceTextHash&&String(match.data.importSourceRow)===String(row.row)&&match.data.accountId===row.data.accountId).slice(0,101);
    const sameSource=sourceCandidates.some(match=>match.data.importFingerprintVersion===2&&match.data.importSourceRow===row.row&&match.data.importFingerprint===row.fingerprint&&match.data.importedFrom===filename);
    if(row.sameRecord||sameSource)row.duplicate=true;
    else if(prior||matches.length||sourceCandidates.length){row.legacyReview=true;row.sourceReview=sourceCandidates.length>0;row.reviewReason=sourceCandidates.length?'发现相同文本与行号的记录，但文件名、字段或来源上下文不同，请核对是否另存。':'发现字段相同的记录，不能仅凭字段或来源标识确认是否为同一次观测。';row.legacyCandidates=[...(row.legacyCandidates||[]),...matches,...sourceCandidates.filter(candidate=>!matches.some(match=>match.data===candidate.data||!!candidate.id&&match.id===candidate.id)),...(prior?[{id:'本文件第 '+prior.row+' 行',data:prior.data,source:'file' as const}]:[])];}
    if(!prior)seen.set(row.fingerprint,row);
  }
  for(const row of results){
    const refs=new Map<string,number>();let unverified=false;
    for(const candidate of row.legacyCandidates||[]){if(candidate.source==='file')continue;if(typeof candidate.id!=='string'||!candidate.id||!Number.isSafeInteger(candidate.revision)||Number(candidate.revision)<1){unverified=true;continue;}const revision=Number(candidate.revision);if(refs.has(candidate.id)&&refs.get(candidate.id)!==revision)unverified=true;refs.set(candidate.id,revision);}
    row.reviewReferences=[...refs].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([id,revision])=>({id,revision}));row.reviewUnverifiable=unverified||row.reviewReferences.length>100;
    row.requestKey='metric-import-v2:'+await digest({data:row.data,expectedAccountRevision:row.accountRevision??null,expectedMetricReferences:row.reviewReferences,allowSeparateSource:row.sourceReview===true});
  }
  return results;
}
