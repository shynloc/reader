import {metricDateInfo,metricDateSortTime} from './metrics-date';

/** Observation time can label/sort a fallback, but cannot satisfy a business-day filter. */
export function contentMetricMatchesBusinessRange(data:unknown,from='',to=''):boolean{
  if(!from&&!to)return true;
  const info=metricDateInfo(data);
  return info.kind==='business'&&!!info.date&&(!from||info.date>=from)&&(!to||info.date<=to);
}

export function compareContentMetricDates(a:{id:string;data:Record<string,unknown>},b:{id:string;data:Record<string,unknown>}):number{
  const left=metricDateSortTime(a.data),right=metricDateSortTime(b.data);
  return left===right?a.id.localeCompare(b.id):left>right?-1:1;
}
