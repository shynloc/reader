import {calendarToday,isCalendarTimezone} from './calendar-dates';
import {metricDateInfo,type MetricDateInfo} from './metrics-date';
import {metricImportPlatform} from './metric-import-account';
import {normalizeMetricNumber} from './metric-import-numbers';

type Data=Record<string,any>;
export type ComparableMetricRecord={id:string;data:Data;metricInputVerification?:Record<string,{status:'verified';actorType:'owner'|'agent';actorId:string;decimalText:string;issuedRevision:number;accountRevision:number}>};
export type MetricAccount={id:string;revision?:number;data:Data};
export type MetricReadPrecision='exact'|'approximate'|'unknown'|'unverified';
export type MetricReadLevel='account'|'content'|'unknown';
export const comparableMetricNames:Record<string,string>={followers:'粉丝',verifiedFollowers:'认证粉丝',following:'正在关注',posts:'累计帖数',views:'浏览量',likes:'点赞',comments:'评论',shares:'分享',revenue:'收入',periodPosts:'周期发帖',originals:'主帖',replies:'回复',topImpression:'最高单帖全站曝光',followerGrowth:'周期涨粉',htImpressions90d:'合格 HT 90日',replyRatio:'回复占比'};
const stockKeys=new Set(['followers','verifiedFollowers','following','posts']);
const accountKeys=new Set([...stockKeys,'followerGrowth','periodPosts','originals','htImpressions90d','replyRatio','accountViews','accountImpressions','accountRevenue']);
const countKeys=new Set([...stockKeys,'followerGrowth','periodPosts','originals','replies','views','likes','comments','shares','topImpression','htImpressions90d','accountViews','accountImpressions']);
const text=(value:unknown)=>typeof value==='string'?value.trim():'';
const stated=(value:unknown)=>value!==undefined&&value!==null&&value!=='';
const json=(value:unknown)=>typeof value==='string'?value.trim():stated(value)?JSON.stringify(value):'';
export const metricValues=(row:ComparableMetricRecord):Data=>{const bag=row.data.values||row.data.metrics;return bag&&typeof bag==='object'&&!Array.isArray(bag)?bag:{};};
export function metricReadLevel(row:ComparableMetricRecord,key:string):MetricReadLevel{const explicit=row.data.metricLevels?.[key]??row.data.level??row.data.scopeType;if(explicit!==undefined)return explicit==='account'?'account':explicit==='content'?'content':'unknown';return accountKeys.has(key)?'account':'unknown';}
export function metricReadPrecision(row:ComparableMetricRecord,key:string,value:unknown=metricValues(row)[key],account?:MetricAccount,requireCurrentAccount=false):MetricReadPrecision{
  const map=row.data.metricPrecision;if(map!==undefined&&map!==null&&(typeof map!=='object'||Array.isArray(map)))return 'unverified';
  if(row.data.approximate!==undefined&&row.data.approximate!==null&&typeof row.data.approximate!=='boolean')return 'unverified';
  if(value===null||value===undefined||row.data.metricPrecision?.[key]==='unknown')return 'unknown';
  if(row.data.approximate===true||row.data.metricPrecision?.[key]==='approximate')return 'approximate';
  const verification=row.metricInputVerification?.[key];if(verification?.status==='verified'&&(!requireCurrentAccount&&!account||!!account&&account.revision===verification.accountRevision)&&(!row.data.metricPrecision?.[key]||row.data.metricPrecision[key]==='exact')&&typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=Number.MAX_SAFE_INTEGER){const parsed=normalizeMetricNumber(verification.decimalText);if(!parsed.preserved&&parsed.value===value)return 'exact';}
  if(typeof value==='number'&&(row.data.metricUnverifiedAfterCreate!==undefined&&row.data.metricUnverifiedAfterCreate!==null&&row.data.metricUnverifiedAfterCreate!==false||row.data.metricUnverifiedAfterRestore!==undefined&&row.data.metricUnverifiedAfterRestore!==null&&row.data.metricUnverifiedAfterRestore!==false||row.data.metricUnverifiedAfterUpdate!==undefined&&row.data.metricUnverifiedAfterUpdate!==null&&row.data.metricUnverifiedAfterUpdate!==false||row.data.correction!==undefined&&row.data.correction!==null))return 'unverified';
  if(typeof value==='number'&&(row.data.origin==='metric-import'&&row.data.importFingerprintVersion!==2||row.data.origin==='screenshot-confirmed')){
    const raw=row.data.rawSource;let original:unknown;
    if(row.data.origin==='screenshot-confirmed')original=Array.isArray(raw?.confirmation?.metrics)?raw.confirmation.metrics.find((item:any)=>item?.key===key)?.rawValue:undefined;
    else{const source=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw.values||raw.metrics||raw:null;original=source&&typeof source==='object'&&!Array.isArray(source)?source[key]:undefined;}
    if(typeof original!=='string')return 'unverified';
    const display=original.trim().replace(/^[¥￥$€£]\s*/,'').replace(/\s*%$/,'');
    if(row.data.origin==='screenshot-confirmed'&&!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(display))return 'unverified';
    const normalizedText=row.data.origin==='screenshot-confirmed'?display.replaceAll(',',''):original;
    const parsed=normalizeMetricNumber(normalizedText);if(parsed.preserved||typeof parsed.value!=='number'||parsed.value!==value)return 'unverified';
  }
  if(typeof value==='number'&&Number.isFinite(value)&&Math.abs(value)<=Number.MAX_SAFE_INTEGER&&(!row.data.metricPrecision?.[key]||row.data.metricPrecision[key]==='exact'))return 'exact';
  return 'unverified';
}
export const metricExactNumber=(row:ComparableMetricRecord,key:string,account?:MetricAccount):number|null=>metricReadPrecision(row,key,metricValues(row)[key],account)==='exact'?metricValues(row)[key]:null;
export function metricStatisticalScope(row:ComparableMetricRecord,key:string){
  const specific=json(row.data.metricScopes?.[key]);if(specific)return specific;
  if(stockKeys.has(key))return ['账号总量 · 观测时点',json(row.data.scope)].filter(Boolean).join(' · ');
  if(key==='htImpressions90d')return ['合格 Home Timeline · 90日',json(row.data.scope)].filter(Boolean).join(' · ');
  return [row.data.scope,row.data.period||row.data.window,row.data.periodFrom,row.data.periodTo].map(json).filter(Boolean).join(' · ');
}
/** Stock observations have no aggregation window; explicit windows remain part of the contract. */
function windowIdentity(row:ComparableMetricRecord,key:string){
  const d=row.data,period=json(d.period),point=stockKeys.has(key)&&!stated(d.window)&&!stated(d.periodFrom)&&!stated(d.periodTo)&&(!period||typeof d.period==='string'&&/(?:观测时点|观测日期|观测时间|观测日|snapshot|profile|point.in.time|cumulative|total)/i.test(period)&&!/(?:过去|最近|近\d|rolling|last\s*\d)/i.test(period));
  return point?'point-observation':JSON.stringify([json(d.period),json(d.window),json(d.periodFrom),json(d.periodTo)]);
}
export const normalizedMetricPlatform=(value:unknown)=>metricImportPlatform(text(value))||text(value).toLowerCase();
/** Shared Dashboard/Analytics identity: an account counter is never a particular post's metric. */
export function accountMetricIdentity(row:ComparableMetricRecord,key:string,account?:MetricAccount){
  const d=row.data,rowPlatform=normalizedMetricPlatform(d.platform),accountPlatform=normalizedMetricPlatform(account?.data.platform),platform=rowPlatform||accountPlatform,date=metricDateInfo(d);
  if(!account||d.accountId!==account.id||!platform||rowPlatform&&accountPlatform&&rowPlatform!==accountPlatform||!Number.isFinite(date.sortTime))return null;
  for(const field of [d.metricScopes?.[key],d.scope,d.metricUnits?.[key],d.timezone,d.period,d.window,d.periodFrom,d.periodTo])if(stated(field)&&typeof field!=='string')return null;
  if(stated(d.timezone)&&!isCalendarTimezone(d.timezone))return null;
  if([d.metricScopes?.[key],d.scope].some(value=>stated(value)&&/^(?:unknown|n\/?a|未知|未提供|暂无|未注明统计口径)$/i.test(text(value))))return null;
  const statisticalScope=metricStatisticalScope(row,key);if(!statisticalScope||metricReadLevel(row,key)!=='account')return null;
  if(!countKeys.has(key)&&!text(d.metricUnits?.[key]))return null;
  if(!stockKeys.has(key)&&key!=='htImpressions90d'&&![d.metricScopes?.[key],d.period,d.window,d.periodFrom,d.periodTo].some(stated))return null;
  return JSON.stringify([platform,statisticalScope,json(d.scope),windowIdentity(row,key),json(d.metricUnits?.[key]),json(d.timezone),date.kind]);
}
export function metricObservedInstant(info:MetricDateInfo){return info.observedAt&&/[T ]\d\d:\d\d.*(?:Z|[+-]\d\d:?\d\d)$/i.test(info.observedAt)?Date.parse(info.observedAt):null;}
export function compareMetricObservations(a:ComparableMetricRecord,b:ComparableMetricRecord){
  const left=metricDateInfo(a.data),right=metricDateInfo(b.data);if(left.sortTime!==right.sortTime)return left.sortTime<right.sortTime?-1:1;
  const x=metricObservedInstant(left),y=metricObservedInstant(right);if(x!==null&&y!==null&&x!==y)return x<y?-1:1;return a.id.localeCompare(b.id);
}
export function metricDefinitelyEarlier(before:MetricDateInfo,after:MetricDateInfo){
  if(before.kind!==after.kind||!Number.isFinite(before.sortTime)||!Number.isFinite(after.sortTime))return false;
  if(before.sortTime!==after.sortTime)return before.sortTime<after.sortTime;
  const a=metricObservedInstant(before),b=metricObservedInstant(after);return a!==null&&b!==null&&a<b;
}
export function metricOrderingAmbiguous(rows:ComparableMetricRecord[],record:ComparableMetricRecord){
  const date=metricDateInfo(record.data),sameDay=rows.filter(row=>metricDateInfo(row.data).sortTime===date.sortTime),observation=metricObservedInstant(date);
  return sameDay.length>1&&(observation===null||sameDay.some(row=>row.id!==record.id&&(metricObservedInstant(metricDateInfo(row.data))===null||metricObservedInstant(metricDateInfo(row.data))===observation)));
}
export function metricDisplay(value:unknown):string{
  if(typeof value==='number'&&Number.isFinite(value)){const displayed=value.toLocaleString('zh-CN',{maximumFractionDigits:20});return Number(displayed.replaceAll(',',''))===value?displayed:String(value);}return typeof value==='string'&&value.trim()?value:'未知';
}
export function metricDifference(after:number,before:number){
  if(!Number.isFinite(after)||!Number.isFinite(before))return null;
  const decimal=(value:number)=>{const [mantissa,exponent='0']=String(value).split('e'),digits=mantissa.replace('.',''),fraction=mantissa.split('.')[1]?.length||0;return {integer:BigInt(digits),scale:fraction-Number(exponent)};};
  const a=decimal(after),b=decimal(before),scale=Math.max(a.scale,b.scale,0),result=a.integer*10n**BigInt(scale-a.scale)-b.integer*10n**BigInt(scale-b.scale),negative=result<0n,absolute=(negative?-result:result).toString().padStart(scale+1,'0');
  const output=Number((negative?'-':'')+(scale?absolute.slice(0,-scale)+'.'+absolute.slice(-scale):absolute));
  if(!Number.isFinite(output)||Math.abs(output)>Number.MAX_SAFE_INTEGER)return null;
  const roundtrip=decimal(output),common=Math.max(scale,roundtrip.scale,0);
  return roundtrip.integer*10n**BigInt(common-roundtrip.scale)===result*10n**BigInt(common-scale)?output:null;
}
function todayFor(account:MetricAccount|undefined,now:Date){return calendarToday(isCalendarTimezone(account?.data.timezone)?account!.data.timezone:'Asia/Shanghai',now);}
export function metricFutureReason(date:MetricDateInfo,today:string,now:Date){
  const observed=metricObservedInstant(date);
  if((date.kind==='business'||date.kind==='observation'&&observed===null)&&date.date!>today)return '业务日期在未来，请先核对';
  if(observed!==null&&observed>now.getTime())return '观测时间在未来，请先核对';
  return '';
}
export function metricSnapshotChronologyReason(before:ComparableMetricRecord|undefined,after:ComparableMetricRecord|undefined,account?:MetricAccount,now=new Date()):string{
  if(!before||!after)return '请选择两份实际快照';
  if(!account||before.data.accountId!==account.id||after.data.accountId!==account.id)return '账号身份未明确或不同';
  if(stated(account.data.timezone)&&!isCalendarTimezone(account.data.timezone))return '账号时区无效，请先核对';
  const a=metricDateInfo(before.data),b=metricDateInfo(after.data),today=todayFor(account,now);
  if(!Number.isFinite(a.sortTime)||!Number.isFinite(b.sortTime))return '日期未知或无效，未计算';
  const future=metricFutureReason(a,today,now)||metricFutureReason(b,today,now);if(future)return future;
  if(a.kind!==b.kind)return '业务日期与仅观测回退的时间依据不同';
  if(!before.id||!after.id||before.id===after.id||!metricDefinitelyEarlier(a,b))return '起始快照需明确早于对照；同日无时钟不推断顺序';
  return '';
}
export function compareAccountMetricValues(before:ComparableMetricRecord|undefined,after:ComparableMetricRecord|undefined,key:string,account?:MetricAccount,now=new Date()):{delta:number|null;reason:string}{
  const chronology=metricSnapshotChronologyReason(before,after,account,now);if(chronology)return {delta:null,reason:chronology};
  if(!before||!after)return {delta:null,reason:'请选择两份实际快照'};
  if(metricReadLevel(before,key)!=='account'||metricReadLevel(after,key)!=='account')return {delta:null,reason:'内容级或层级未注明，请按明确内容关联比较'};
  const identity=accountMetricIdentity(before,key,account);if(!identity||identity!==accountMetricIdentity(after,key,account))return {delta:null,reason:'口径、周期、单位、平台、时区或时间依据不同／未明确'};
  const first=metricExactNumber(before,key,account),second=metricExactNumber(after,key,account);if(first===null||second===null)return {delta:null,reason:'保留近似、未知或未核实读数，未计算'};
  const delta=metricDifference(second,first);return {delta,reason:delta===null?'数值差超出可精确计算范围':''};
}
export type AccountMetricSeries={groups:Array<{id:string;label:string;records:ComparableMetricRecord[]}>;excluded:Array<{id:string;reason:string}>};
/** Read-only account trends reject content/unknown levels and unordered same-day samples. */
export function buildAccountMetricSeries(records:ComparableMetricRecord[],key:string,account?:MetricAccount,now=new Date()):AccountMetricSeries{
  const groups=new Map<string,{id:string;label:string;records:ComparableMetricRecord[]}>(),excluded:AccountMetricSeries['excluded']=[],today=todayFor(account,now);
  for(const row of records){if(metricValues(row)[key]===undefined)continue;const date=metricDateInfo(row.data),identity=accountMetricIdentity(row,key,account);let reason='';
    if(!account||row.data.accountId!==account.id)reason='账号身份未明确或不同';
    else if(stated(account.data.timezone)&&!isCalendarTimezone(account.data.timezone))reason='账号时区无效，请先核对';
    else if(!Number.isFinite(date.sortTime))reason='日期未知或无效';
    else if(metricFutureReason(date,today,now))reason=metricFutureReason(date,today,now);
    else if(metricReadLevel(row,key)!=='account')reason=metricReadLevel(row,key)==='content'?'内容级指标，请按内容查看':'指标层级未注明';
    else if(!identity)reason='统计口径、周期或平台身份未明确';
    else if(metricExactNumber(row,key,account)===null)reason='近似、未知或未核实读数';
    if(reason){excluded.push({id:row.id,reason});continue;}
    const existing=groups.get(identity!);if(existing)existing.records.push(row);else groups.set(identity!,{id:identity!,label:[metricStatisticalScope(row,key),windowIdentity(row,key)==='point-observation'?'观测时点':text(row.data.period||row.data.window),text(row.data.metricUnits?.[key])?'单位 '+row.data.metricUnits[key]:'原单位未另注',text(row.data.timezone)||'时区未另注',date.kind==='business'?'业务日期':'仅观测回退'].filter(Boolean).join(' · '),records:[row]});
  }
  for(const group of groups.values()){
    const buckets=new Map<number,ComparableMetricRecord[]>(),unordered=new Set<string>();
    for(const row of group.records){const day=metricDateInfo(row.data).sortTime,bucket=buckets.get(day)||[];bucket.push(row);buckets.set(day,bucket);}
    for(const bucket of buckets.values())if(bucket.length>1){const clocks=bucket.map(row=>metricObservedInstant(metricDateInfo(row.data))),missingClock=clocks.includes(null),frequencies=new Map<number,number>();for(const clock of clocks)if(clock!==null)frequencies.set(clock,(frequencies.get(clock)||0)+1);for(let i=0;i<bucket.length;i++)if(missingClock||(frequencies.get(clocks[i]!)||0)>1)unordered.add(bucket[i].id);}
    group.records=group.records.filter(row=>{if(unordered.has(row.id)){excluded.push({id:row.id,reason:'同日多份记录的先后未明确'});return false;}return true;}).sort(compareMetricObservations);
  }
  return {groups:[...groups.values()].filter(group=>group.records.length),excluded};
}
