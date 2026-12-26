import {calendarToday,isCalendarTimezone} from './calendar-dates';
import {metricDateInfo,metricDateLabel,type MetricDateInfo} from './metrics-date';
import {metricValues as values,metricReadLevel as level,metricReadPrecision as precision,metricStatisticalScope as scope,accountMetricIdentity as contract,compareMetricObservations as compare,metricDefinitelyEarlier as definitelyEarlier,metricOrderingAmbiguous,metricFutureReason,metricDisplay as dashboardMetricDisplay,metricDifference as difference,comparableMetricNames as names,type ComparableMetricRecord,type MetricAccount} from './metric-comparison';

export type DashboardMetricRecord=ComparableMetricRecord;
type Account=MetricAccount;
export type DashboardMetricValue={key:string;label:string;value:number|string|null;display:string;precision:'exact'|'approximate'|'unknown'|'unverified';level:'account'|'content'|'unknown';scope:string;unit:string;delta:number|null;baseline:{id:string;date:string;value:number}|null;reason:string};
export type DashboardMetricSummary={accountId:string|null;record:DashboardMetricRecord;date:MetricDateInfo;historical:boolean;future:boolean;orderAmbiguous:boolean;undatedCount:number;valueCount:number;values:DashboardMetricValue[]};
export {dashboardMetricDisplay};
const text=(value:unknown)=>typeof value==='string'?value.trim():'';

/** One recent dated record per account, with no invented date, precision, total or attribution. */
export function buildDashboardMetricSummaries(metrics:DashboardMetricRecord[],accounts:Account[],now=new Date()):DashboardMetricSummary[]{
  const groups=new Map<string,DashboardMetricRecord[]>(),accountMap=new Map(accounts.map(account=>[account.id,account]));
  for(const row of metrics){const key=text(row.data.accountId)||'unassigned:'+row.id;const group=groups.get(key)||[];group.push(row);groups.set(key,group);}
  const output:DashboardMetricSummary[]=[];
  for(const group of groups.values()){
    const dated=group.filter(row=>Number.isFinite(metricDateInfo(row.data).sortTime)).sort(compare),record=dated.at(-1)||[...group].sort((a,b)=>a.id.localeCompare(b.id))[0];
    const accountId=text(record.data.accountId)||null,account=accountId?accountMap.get(accountId):undefined,date=metricDateInfo(record.data),orderAmbiguous=metricOrderingAmbiguous(dated,record);
    const zone=isCalendarTimezone(account?.data.timezone)?account!.data.timezone:'Asia/Shanghai',today=calendarToday(zone,now),future=!!metricFutureReason(date,today,now),historical=record.data.historical===true||!!date.date&&date.date<today;
    const bag=values(record),keys=Object.keys(bag).filter(key=>bag[key]===null||typeof bag[key]==='string'||typeof bag[key]==='number'&&Number.isFinite(bag[key]));
    keys.sort((a,b)=>{const first=Object.keys(names),x=first.indexOf(a),y=first.indexOf(b);return (x<0?first.length:x)-(y<0?first.length:y)||a.localeCompare(b);});
    const rows=keys.slice(0,4).map(key=>{
      const raw=bag[key],readPrecision=precision(record,key,raw,account,true),readLevel=level(record,key),identity=contract(record,key,account);let reason='',baseline:DashboardMetricValue['baseline']=null,delta:number|null=null;
      if(!Number.isFinite(date.sortTime))reason='日期未知或无效，未计算变化';
      else if(future)reason=metricFutureReason(date,today,now);
      else if(orderAmbiguous)reason='同日多份记录的先后未明确';
      else if(readPrecision!=='exact')reason='近似、未知或未核实读数，未计算变化';
      else if(readLevel!=='account')reason=readLevel==='content'?'内容级指标，请在数据中心按内容比较':'指标层级未注明，未计算变化';
      else if(!identity)reason='统计口径或平台身份需核对';
      else{
        const candidates=dated.filter(row=>row.id!==record.id&&definitelyEarlier(metricDateInfo(row.data),date)&&precision(row,key,values(row)[key],account)==='exact'&&contract(row,key,account)===identity),before=candidates.at(-1);
        if(before&&metricOrderingAmbiguous(candidates,before))reason='基期同日多份同口径记录的先后未明确，未计算变化';
        else if(before){const number=values(before)[key] as number;baseline={id:before.id,date:metricDateLabel(before.data),value:number};delta=difference(raw as number,number);if(delta===null){baseline=null;reason='数值差超出可精确计算范围';}}
        else reason='暂无同口径的精确基期';
      }
      return {key,label:names[key]||key,value:raw as number|string|null,display:dashboardMetricDisplay(raw),precision:readPrecision,level:readLevel,scope:scope(record,key)||'未注明统计口径',unit:text(record.data.metricUnits?.[key]),delta,baseline,reason};
    });
    output.push({accountId,record,date,historical,future,orderAmbiguous,undatedCount:group.length-dated.length-(dated.length?0:1),valueCount:keys.length,values:rows});
  }
  return output.sort((a,b)=>compare(b.record,a.record));
}
