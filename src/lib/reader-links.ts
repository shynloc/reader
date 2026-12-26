export type LegacyReaderAnchorResult={status:'mapped';itemId:number}|{status:'unavailable'}|{status:'unmapped'};
export type ReaderAnchorDecision={kind:'target';itemId:number}|{kind:'unavailable'}|{kind:'none'};
export const numericReaderItemId=(value:unknown):number|null=>{
  if(typeof value!=='string'||!/^[1-9]\d{0,9}$/.test(value))return null;
  const id=Number(value);return Number.isInteger(id)&&id<=2147483647?id:null;
};
export function readerItemIdFromHash(hash:string){return hash.startsWith('#item-')?numericReaderItemId(hash.slice(6)):null;}
export function dailyReaderHref(topic?:string,date?:string,itemId?:number){
  const query=new URLSearchParams();if(topic)query.set('topic',topic);if(date)query.set('date',date);
  const anchor=itemId!==undefined&&numericReaderItemId(String(itemId))!==null?'#item-'+itemId:'';
  return '/daily'+(query.size?'?'+query:'')+anchor;
}
/** The server cannot see a URL fragment; browsers carry it across this legacy redirect. */
export function legacyReaderRedirect(params:{topic?:unknown;date?:unknown}):string|null{
  const topic=typeof params.topic==='string'?params.topic:'',date=typeof params.date==='string'?params.date:'';
  if(!topic&&!date)return null;const query=new URLSearchParams();if(topic)query.set('topic',topic);if(date)query.set('date',date);query.set('legacy','1');return '/daily?'+query;
}
export function resolveReaderAnchor(hash:string,mapping:LegacyReaderAnchorResult,itemIds:readonly number[],legacy=true):ReaderAnchorDecision{
  if(!legacy)return {kind:'none'};const original=readerItemIdFromHash(hash);if(original===null)return {kind:'none'};
  if(mapping.status==='unavailable')return {kind:'unavailable'};
  if(mapping.status==='mapped')return numericReaderItemId(String(mapping.itemId))!==null&&itemIds.includes(mapping.itemId)?{kind:'target',itemId:mapping.itemId}:{kind:'unavailable'};
  return itemIds.includes(original)?{kind:'target',itemId:original}:{kind:'unavailable'};
}
