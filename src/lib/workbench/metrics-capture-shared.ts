import {z} from 'zod';
import {isCalendarTimezone} from './calendar-dates';
import {metricDifference,metricExactNumber,metricSnapshotChronologyReason,normalizedMetricPlatform} from './metric-comparison';
import {normalizeMetricNumber} from './metric-import-numbers';

export type MetricPrecision='exact'|'approximate'|'unknown';
export type MetricLevel='account'|'content'|'unknown';
export type CaptureMetric={key:string;label:string;rawValue:string;value:number|null;precision:MetricPrecision;level:MetricLevel;scope:string;period:string;unit:string;notes:string;needsReview:true};
export type MetricCaptureCandidate={platform:string;accountHint:string;asOf:string;period:string;periodFrom:string;periodTo:string;timezone:string;contentTitle:string;contentUrl:string;metrics:CaptureMetric[];warnings:string[]};
export type MetricCaptureResponse={schemaVersion:1;candidate:MetricCaptureCandidate;evidence:{assetId:string;assetRevision:number;assetSha256:string;mime:string;size:number;modelId:string;modelRevision:number;model:string;capturedAt:string;rawSource:string};message:string};
export type ReviewMetric=CaptureMetric&{included:boolean};
export type MetricCaptureReview={accountId:string;asOf:string;period:string;periodFrom:string;periodTo:string;timezone:string;scope:string;associationKind:'account'|'task'|'variant'|'project'|'external';associationId:string;contentUrl:string;contentTitle:string;note:string;metrics:ReviewMetric[];confirmed:boolean};
export type CaptureRecord={id:string;kind?:string;revision?:number;data:Record<string,any>;metricInputVerification?:Record<string,{status:'verified';actorType:'owner'|'agent';actorId:string;decimalText:string;issuedRevision:number;accountRevision:number}>};
export type CaptureStore=Record<string,CaptureRecord[]>;
export const accountOnlyMetricKeys=new Set(['followers','verifiedFollowers','following','followerGrowth','periodPosts','originals','htImpressions90d','replyRatio','accountViews','accountImpressions','accountRevenue']);
const trim=(value:unknown)=>typeof value==='string'?value.trim():'';
const nullableText=(max:number)=>z.string().max(max).nullable();
const captureSchema=z.object({
  schemaVersion:z.literal(1),platform:nullableText(80),accountHint:nullableText(200),asOf:nullableText(10),period:nullableText(200),periodFrom:nullableText(10),periodTo:nullableText(10),timezone:nullableText(80),contentTitle:nullableText(500),contentUrl:nullableText(2000),
  metrics:z.array(z.object({key:z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),label:z.string().min(1).max(120),rawValue:nullableText(150),value:z.number().finite().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).nullable(),precision:z.enum(['exact','approximate','unknown']),level:z.enum(['account','content','unknown']),scope:nullableText(300),period:nullableText(200),unit:nullableText(80),notes:nullableText(800)}).strict()).max(80),warnings:z.array(z.string().max(800)).max(30)
}).strict();

export function modelSupportsMetricImages(data:Record<string,unknown>):boolean{
  const capabilities=Array.isArray(data.capabilities)?data.capabilities:typeof data.capabilities==='string'?data.capabilities.split(','):[];
  return data.supportsVision===true||capabilities.some(item=>typeof item==='string'&&['vision','image_input'].includes(item.trim().toLowerCase()));
}
export function validMetricDate(value:string):boolean{
  return /^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
}
export function exactMetricValue(rawValue:string):number|null{
  const raw=rawValue.trim().replace(/^[¥￥$€£]\s*/, '').replace(/\s*%$/, '');
  if(!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(raw))return null;
  const result=normalizeMetricNumber(raw.replaceAll(',',''));return !result.preserved&&typeof result.value==='number'?result.value:null;
}
function approximateDisplay(value:string){return /[≈约近]|(?:\d\s*(?:[kmb]|万|亿|千|百))|^[<>≥≤]|\d\s*\+$/i.test(value);}
function unknownDisplay(value:string){return !value||/^(?:[-—–]+|n\/?a|unknown|null|未提供|未知|暂无)$/i.test(value);}
export function normalizeCaptureCandidate(input:unknown):MetricCaptureCandidate{
  const parsed=captureSchema.safeParse(input);if(!parsed.success)throw new Error('识别结果不符合指标结构，请重试或手工录入。');
  const value=parsed.data,seen=new Set<string>();
  for(const field of ['asOf','periodFrom','periodTo'] as const)if(value[field]&&!validMetricDate(value[field]!))throw new Error('识别结果包含无效业务日期，请重试或手工录入。');
  const metrics=value.metrics.map(row=>{
    if(seen.has(row.key))throw new Error('识别结果包含重复指标名，请重试或手工录入。');seen.add(row.key);
    const rawValue=trim(row.rawValue),notes=[trim(row.notes)];let precision=row.precision,numeric=row.value;
    if(unknownDisplay(rawValue)){precision='unknown';numeric=null;}
    else if(approximateDisplay(rawValue)||precision==='approximate'){precision='approximate';numeric=null;notes.push('保留近似显示值，不换算为精确数值。');}
    else if(precision==='exact'){
      const exact=exactMetricValue(rawValue);
      if(exact===null||(numeric!==null&&numeric!==exact)){precision='unknown';numeric=null;notes.push('显示值与数值无法一致核验，请人工纠正。');}else numeric=exact;
    }else numeric=null;
    let level=row.level;if(accountOnlyMetricKeys.has(row.key)){level='account';if(row.level==='content')notes.push('账号总量指标不能当作单条内容表现。');}
    return {key:row.key,label:row.label,rawValue,value:numeric,precision,level,scope:trim(row.scope),period:trim(row.period),unit:trim(row.unit)||(/%$/.test(rawValue)?'%':''),notes:notes.filter(Boolean).join(' '),needsReview:true as const};
  });
  return {platform:trim(value.platform),accountHint:trim(value.accountHint),asOf:trim(value.asOf),period:trim(value.period),periodFrom:trim(value.periodFrom),periodTo:trim(value.periodTo),timezone:trim(value.timezone),contentTitle:trim(value.contentTitle),contentUrl:trim(value.contentUrl),metrics,warnings:value.warnings};
}
export function safeContentURL(value:unknown):string{
  try{const url=new URL(trim(value));if(!['https:','http:'].includes(url.protocol)||url.username||url.password)return '';return url.href;}catch{return '';}
}
export function resolveCaptureAssociation(kind:MetricCaptureReview['associationKind'],id:string,url:string,accountId:string,store:CaptureStore):Record<string,string>{
  if(kind==='account')return {};
  if(kind==='external'){const contentUrl=safeContentURL(url);if(!contentUrl)throw new Error('请填写有效的单条内容链接。');return {contentUrl,contentAssociationKind:'external'};}
  const bucket=kind==='task'?'tasks':kind==='variant'?'variants':'projects',record=(store[bucket]||[]).find(row=>row.id===id);
  if(!record||(kind==='task'&&record.data.type!=='publish'))throw new Error('所选内容关联不存在，请重新选择。');
  if(record.data.accountId&&record.data.accountId!==accountId)throw new Error('所选发布任务或平台稿不属于当前账号。');
  if(kind==='project')return {projectId:record.id,contentAssociationKind:'project'};
  const variant=kind==='variant'?record:(store.variants||[]).find(row=>row.id===record.data.variantId);
  return {...(kind==='task'?{taskId:record.id}:{}),...(variant?{variantId:variant.id,...(typeof variant.data.projectId==='string'?{projectId:variant.data.projectId}:{})}:{}),contentAssociationKind:kind,...(kind==='task'&&safeContentURL(record.data.resultUrl)?{contentUrl:safeContentURL(record.data.resultUrl)}:{})};
}
const canonical=(value:unknown):string=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as Record<string,unknown>)[key])).join(',')+'}':JSON.stringify(value);
export async function metricCaptureFingerprint(data:Record<string,any>):Promise<string>{
  const identity=Object.fromEntries(['accountId','asOf','period','periodFrom','periodTo','timezone','scope','values','metricScopes','metricPrecision','metricLevels','metricUnits','taskId','variantId','projectId','contentUrl','sourceAssetSha256'].map(key=>[key,data[key]??null]));
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical(identity)));return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
}
export async function buildConfirmedCaptureMetric(result:MetricCaptureResponse,review:MetricCaptureReview,store:CaptureStore,confirmedAt=new Date().toISOString()):Promise<{data:Record<string,unknown>;fingerprint:string}>{
  if(!review.confirmed)throw new Error('请先逐项核对截图、指标、账号、日期及统计口径。');
  const account=(store.accounts||[]).find(row=>row.id===review.accountId);if(!account)throw new Error('请选择实际运营账号。');
  if(!validMetricDate(review.asOf))throw new Error('请填写有效业务日期，不能用采集时间代替。');
  if(review.period.length>200||review.scope.length>300||review.note.length>4000||review.contentTitle.length>500||review.contentUrl.length>2000)throw new Error('周期、口径或备注过长，请缩短后确认。');
  if(!trim(review.period))throw new Error('请说明统计周期，例如观测时点、过去7天或固定日期范围。');
  if(!!review.periodFrom!==!!review.periodTo||review.periodFrom&&(!validMetricDate(review.periodFrom)||!validMetricDate(review.periodTo)||review.periodFrom>review.periodTo))throw new Error('统计周期起止日期无效。');
  try{if(!trim(review.timezone))throw new Error();new Intl.DateTimeFormat('zh-CN',{timeZone:review.timezone});}catch{throw new Error('请填写有效平台时区，例如 Asia/Shanghai。');}
  const association=resolveCaptureAssociation(review.associationKind,review.associationId,review.contentUrl,review.accountId,store),included=review.metrics.filter(row=>row.included);
  if(!included.length||included.length>80)throw new Error('请选择1至80个已核对指标。');
  const values:Record<string,number|string|null>={},metricScopes:Record<string,string>={},metricPrecision:Record<string,MetricPrecision>={},metricLevels:Record<string,MetricLevel>={},metricUnits:Record<string,string>={},seen=new Set<string>();
  for(const row of included){
    if(!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(row.key)||seen.has(row.key))throw new Error('指标字段名需唯一，并使用英文、数字或下划线。');seen.add(row.key);
    if(row.rawValue.length>150||row.scope.length>300||row.period.length>200||row.unit.length>80||row.notes.length>800||row.label.length>120)throw new Error('指标文字过长，请缩短后确认。');
    if(row.level==='unknown'||!['account','content'].includes(row.level))throw new Error('请明确每个所选指标属于账号总量还是内容数据。');
    if(row.level==='content'&&accountOnlyMetricKeys.has(row.key))throw new Error('粉丝等账号总量不能归为单条内容表现。');
    if(row.level==='content'&&review.associationKind==='account')throw new Error('内容级指标需要明确关联发布任务、平台稿、项目或单条内容链接。');
    const scope=trim(row.scope)||trim(review.scope);if(!scope)throw new Error('请填写每个所选指标的统计口径。');
    const raw=trim(row.rawValue),exact=exactMetricValue(raw);
    if(row.precision==='exact'){if(exact===null||approximateDisplay(raw))throw new Error('精确指标必须填写完整数值；24.6K等读数应保留为近似。');values[row.key]=exact;}
    else if(row.precision==='approximate'){if(unknownDisplay(raw))throw new Error('近似指标也需要保留实际显示值。');values[row.key]=raw;}
    else if(row.precision==='unknown')values[row.key]=null;else throw new Error('指标精度无效。');
    metricScopes[row.key]=[scope,trim(row.period)||review.period,review.periodFrom&&review.periodTo?review.periodFrom+'—'+review.periodTo:''].filter(Boolean).join(' · ');metricPrecision[row.key]=row.precision;metricLevels[row.key]=row.level;metricUnits[row.key]=trim(row.unit)||(/%$/.test(raw)?'%':'');
  }
  if(Object.values(values).every(value=>value===null))throw new Error('全部指标均未知，请补充真实读数后再保存。');
  const data:Record<string,unknown>={accountId:account.id,platform:trim(account.data.platform),asOf:review.asOf,period:trim(review.period),periodFrom:review.periodFrom||null,periodTo:review.periodTo||null,timezone:review.timezone,scope:trim(review.scope),values,metricScopes,metricPrecision,metricLevels,metricUnits,...association,...(review.associationKind!=='account'?{contentTitle:trim(review.contentTitle)}:{}),source:'截图识别，经人工核对',origin:'screenshot-confirmed',sourceAssetId:result.evidence.assetId,sourceAssetSha256:result.evidence.assetSha256,modelId:result.evidence.modelId,observedAt:result.evidence.capturedAt,note:trim(review.note),precisionNote:'近似读数保留原显示精度；未知值不当作零。',rawSource:{type:'screenshot-vision',evidence:result.evidence,candidate:result.candidate,confirmation:{confirmedAt,accountId:account.id,...(review.associationKind==='external'?{contentUrl:association.contentUrl}:{}),metrics:included.map(({included:_,...row})=>row)}}};
  const fingerprint=await metricCaptureFingerprint(data);data.importFingerprint=fingerprint;return {data,fingerprint};
}

export function contentMetricEntries(row:CaptureRecord):Array<[string,number|string|null]>{
  const values=row.data.values||row.data.metrics||{};if(!values||typeof values!=='object'||Array.isArray(values))return [];
  return Object.entries(values).filter(([key,value])=>!accountOnlyMetricKeys.has(key)&&(row.data.metricLevels?.[key]??row.data.level??row.data.scopeType)==='content'&&(value===null||typeof value==='number'&&Number.isFinite(value)||typeof value==='string')).map(([key,value])=>[key,value as number|string|null]);
}
export function resolveMetricContent(row:CaptureRecord,store:CaptureStore):{identity:string;kind:string;title:string;taskId?:string;variantId?:string;projectId?:string;url?:string}|null{
  const taskId=trim(row.data.taskId||row.data.publicationTaskId),variantId=trim(row.data.variantId),projectId=trim(row.data.projectId),url=safeContentURL(row.data.contentUrl);
  if(taskId){const task=(store.tasks||[]).find(item=>item.id===taskId&&item.data.type==='publish');if(!task||task.data.accountId&&task.data.accountId!==row.data.accountId)return null;const variant=(store.variants||[]).find(item=>item.id===task.data.variantId);return {identity:'task:'+taskId,kind:'发布内容',title:trim(task.data.snapshot?.title||task.data.title)||taskId,taskId,...(variant?{variantId:variant.id,projectId:trim(variant.data.projectId)}:{}),url:safeContentURL(task.data.resultUrl)||url||undefined};}
  if(variantId){const variant=(store.variants||[]).find(item=>item.id===variantId);if(!variant||variant.data.accountId&&variant.data.accountId!==row.data.accountId)return null;return {identity:'variant:'+variantId,kind:'平台稿关联',title:trim(variant.data.title)||variantId,variantId,projectId:trim(variant.data.projectId),url:url||undefined};}
  if(projectId){const project=(store.projects||[]).find(item=>item.id===projectId);if(!project)return null;return {identity:'project:'+projectId,kind:'项目关联',title:trim(project.data.title)||projectId,projectId,url:url||undefined};}
  if(url)return {identity:'url:'+url,kind:'外部单条内容',title:trim(row.data.contentTitle)||url,url};
  return null;
}
function comparisonContentURL(value:unknown):string{if(!safeContentURL(value))return '';try{return new URL(trim(value)).href;}catch{return '';}}
function contentComparisonIdentity(row:CaptureRecord,store:CaptureStore):string|null{
  const data=row.data,resolved=resolveMetricContent(row,store),rawURL=data.contentUrl,url=comparisonContentURL(rawURL),account=(store.accounts||[]).find(item=>item.id===data.accountId),platform=normalizedMetricPlatform(account?.data.platform);if(!resolved)return null;
  const platformMatches=(value:unknown)=>value===undefined||value===null||value===''||typeof value==='string'&&!!platform&&normalizedMetricPlatform(value)===platform;
  if(rawURL!==undefined&&rawURL!==null&&rawURL!==''&&!url)return null;
  for(const field of ['taskId','publicationTaskId','variantId','projectId'])if(data[field]!==undefined&&data[field]!==null&&data[field]!==''&&typeof data[field]!=='string')return null;
  if(trim(data.taskId)&&trim(data.publicationTaskId)&&trim(data.taskId)!==trim(data.publicationTaskId))return null;
  if(resolved.taskId){
    const task=(store.tasks||[]).find(item=>item.id===resolved.taskId),variant=(store.variants||[]).find(item=>item.id===task?.data.variantId),taskURL=comparisonContentURL(task?.data.resultUrl);
    if(!task||task.data.accountId!==data.accountId||!platformMatches(task.data.platform)||variant?.data.accountId&&variant.data.accountId!==data.accountId||variant&&!platformMatches(variant.data.platform))return null;
    if(task.data.resultUrl!==undefined&&task.data.resultUrl!==null&&task.data.resultUrl!==''&&!taskURL)return null;
    if(trim(data.variantId)&&(!variant||variant.id!==trim(data.variantId)))return null;
    if(trim(data.projectId)&&(!variant||trim(variant.data.projectId)!==trim(data.projectId)))return null;
    if(taskURL&&url&&taskURL!==url)return null;
    return 'task:'+resolved.taskId;
  }
  if(trim(data.variantId)){const variant=(store.variants||[]).find(item=>item.id===trim(data.variantId));if(!variant||variant.data.accountId!==data.accountId||!platformMatches(variant.data.platform)||trim(data.projectId)&&trim(variant.data.projectId)!==trim(data.projectId))return null;}
  if(trim(data.projectId)){const project=(store.projects||[]).find(item=>item.id===trim(data.projectId));if(!project||Array.isArray(project.data.accountIds)&&project.data.accountIds.length&&!project.data.accountIds.includes(data.accountId))return null;}
  // A project or draft can cover more than one publication; a single content URL is required.
  if(data.origin==='screenshot-confirmed'&&url&&comparisonContentURL(data.rawSource?.confirmation?.contentUrl)!==url)return null;
  return url?'url:'+url:null;
}
const contentCountKeys=new Set(['views','impressions','likes','comments','shares','replies','clicks','saves','bookmarks']);
const unknownContext=/^(?:unknown|n\/?a|未知|未提供|暂无|未注明统计口径)$/i;
function contentMetricContext(row:CaptureRecord,key:string):{scope:string;window:string;unit:string;timezone:string;reason:string}{
  const data=row.data,specific=data.metricScopes?.[key],unit=data.metricUnits?.[key],fields=[specific,data.scope,unit,data.period,data.window,data.periodFrom,data.periodTo,data.timezone];
  if([data.metricScopes,data.metricUnits,data.metricPrecision,data.metricLevels].some(value=>value!==undefined&&value!==null&&(typeof value!=='object'||Array.isArray(value))))return {scope:'',window:'',unit:'',timezone:'',reason:'指标口径、单位或精度格式无效'};
  if(fields.some(value=>value!==undefined&&value!==null&&value!==''&&typeof value!=='string'))return {scope:'',window:'',unit:'',timezone:'',reason:'口径、周期、单位或时区格式无效'};
  if(fields.some(value=>unknownContext.test(trim(value))))return {scope:'',window:'',unit:'',timezone:'',reason:'口径、周期、单位或时区未明确'};
  const scope=JSON.stringify([trim(specific),trim(data.scope)]),window=JSON.stringify([trim(data.period),trim(data.window),trim(data.periodFrom),trim(data.periodTo)]),timezone=trim(data.timezone),unitText=trim(unit);
  if(!trim(specific)&&!trim(data.scope))return {scope,window,unit:unitText,timezone,reason:'统计口径未提供'};
  const explicitCumulative=/(?:^|[·|，,\s])(?:发布以来|累计|全部时间|cumulative|all[\s-]*time|since\s+(?:publication|published)|total)$/i.test(trim(specific));
  if(!explicitCumulative&&![data.period,data.window,data.periodFrom,data.periodTo].some(value=>!!trim(value)))return {scope,window,unit:unitText,timezone,reason:'统计周期未明确'};
  if(!!trim(data.periodFrom)!==!!trim(data.periodTo))return {scope,window,unit:unitText,timezone,reason:'统计周期起止不完整'};
  if(trim(data.periodFrom)&&(!validMetricDate(trim(data.periodFrom))||!validMetricDate(trim(data.periodTo))||trim(data.periodFrom)>trim(data.periodTo)))return {scope,window,unit:unitText,timezone,reason:'统计周期起止日期无效'};
  if(timezone&&!isCalendarTimezone(timezone))return {scope,window,unit:unitText,timezone,reason:'时区无效'};
  if(!unitText&&!contentCountKeys.has(key))return {scope,window,unit:unitText,timezone,reason:'指标单位未明确'};
  return {scope,window,unit:unitText,timezone,reason:''};
}
export function compareContentMetricSnapshots(before:CaptureRecord,after:CaptureRecord,store:CaptureStore,now=new Date()):{reason:string;rows:Array<{key:string;before:number|string|null|undefined;after:number|string|null|undefined;delta:number|null;reason:string}>}{
  const a=new Map(contentMetricEntries(before)),b=new Map(contentMetricEntries(after)),keys=[...new Set([...a.keys(),...b.keys()])],blocked=(reason:string)=>({reason,rows:keys.map(key=>({key,before:a.get(key),after:b.get(key),delta:null,reason}))});
  const account=(store.accounts||[]).find(item=>item.id===before.data.accountId),chronology=metricSnapshotChronologyReason(before,after,account,now);if(chronology)return blocked(chronology);
  const left=resolveMetricContent(before,store),right=resolveMetricContent(after,store);
  const firstIdentity=contentComparisonIdentity(before,store),secondIdentity=contentComparisonIdentity(after,store);
  if(!left||!right||!firstIdentity||firstIdentity!==secondIdentity)return blocked('内容身份或关联账号、平台未明确或不一致；项目或平台稿需提供同一单条内容链接。');
  for(const field of ['taskId','variantId','projectId'] as const)if(left[field]&&right[field]&&left[field]!==right[field])return blocked('内容关联的发布任务、平台稿或项目不一致，未计算。');
  for(const field of ['taskId','publicationTaskId','variantId','projectId','contentUrl'])if(trim(before.data[field])&&trim(after.data[field])&&(field==='contentUrl'?comparisonContentURL(before.data[field])!==comparisonContentURL(after.data[field]):trim(before.data[field])!==trim(after.data[field])))return blocked('内容关联或单条内容链接不一致，未计算。');
  const platform=normalizedMetricPlatform(account?.data.platform),aPlatform=normalizedMetricPlatform(before.data.platform),bPlatform=normalizedMetricPlatform(after.data.platform);
  if([before.data.platform,after.data.platform,account?.data.platform].some(value=>value!==undefined&&value!==null&&value!==''&&typeof value!=='string')||!platform||aPlatform&&aPlatform!==platform||bPlatform&&bPlatform!==platform)return blocked('平台身份未明确或与账号不一致。');
  return {reason:'',rows:keys.map(key=>{
    const first=a.get(key),second=b.get(key),firstContext=contentMetricContext(before,key),secondContext=contentMetricContext(after,key);
    let reason=firstContext.reason||secondContext.reason;if(!reason&&firstContext.scope!==secondContext.scope)reason='统计口径或周期不同';else if(!reason&&firstContext.window!==secondContext.window)reason='统计周期或起止日期不同';else if(!reason&&firstContext.unit!==secondContext.unit)reason='单位不同';else if(!reason&&firstContext.timezone!==secondContext.timezone)reason='时区不同';
    const firstValue=metricExactNumber(before,key,account),secondValue=metricExactNumber(after,key,account);if(!reason&&(first===undefined||second===undefined||firstValue===null||secondValue===null))reason='保留近似、未知或未核实读数，未计算';
    const delta=reason?null:metricDifference(secondValue!,firstValue!);if(!reason&&delta===null)reason='数值差超出可精确计算范围';
    return {key,before:first,after:second,delta,reason};
  })};
}
