/** Browser-side bounded traversal of the immutable-ID scan endpoint. A scan spans
 * requests and is not a transaction snapshot. Versions detect observed changes. */
export type ScanRecord={id:string;kind:string};
export type ScanVersion={count:number;fingerprint:string};
export type ScanCoverage={loaded:number;total:number;hasMore:boolean;changed:boolean;cursor:string};
export type ScanPage<T extends ScanRecord>={items:T[];nextCursor:string|null};
const ID=/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/;
export function recordCoverageComplete(coverage:Record<string,ScanCoverage>|undefined,kind:string){return !coverage||!!coverage[kind]&&!coverage[kind].hasMore&&!coverage[kind].changed;}
export function canCreateTopicFromArticle(coverage:Record<string,ScanCoverage>|undefined,linkedTopicFound:boolean){return linkedTopicFound||recordCoverageComplete(coverage,'topics');}
export function canCreateProjectFromTopic(coverage:Record<string,ScanCoverage>|undefined,projectFound:boolean,articleIds:readonly string[],loadedArticleIds:ReadonlySet<string>){return projectFound||recordCoverageComplete(coverage,'projects')&&(!articleIds.length||!coverage||!!coverage.articles&&!coverage.articles.changed)&&articleIds.every(id=>loadedArticleIds.has(id));}
export function sameScanVersion(a:ScanVersion|undefined,b:ScanVersion|undefined){const x=a||{count:0,fingerprint:'0'},y=b||{count:0,fingerprint:'0'};return Number.isSafeInteger(x.count)&&x.count>=0&&Number.isSafeInteger(y.count)&&y.count>=0&&/^-?\d+(?::-?\d+){0,2}$/.test(x.fingerprint)&&/^-?\d+(?::-?\d+){0,2}$/.test(y.fingerprint)&&x.count===y.count&&x.fingerprint===y.fingerprint;}
export async function scanRecordBatch<T extends ScanRecord>(kind:string,fetchPage:(after:string,limit:number)=>Promise<ScanPage<T>>,after='',maximum=20000){
  if(!Number.isSafeInteger(maximum)||maximum<1||after!==''&&!ID.test(after))throw new Error('加载范围无效。');const items:T[]=[];let cursor=after,hasMore=true;
  const page=async(limit:number)=>{const result=await fetchPage(cursor,limit);if(!result||!Array.isArray(result.items)||result.items.length>limit)throw new Error('记录分页返回无效，请刷新重试。');let previous=cursor;for(const item of result.items){if(!item||item.kind!==kind||typeof item.id!=='string'||!ID.test(item.id)||item.id<=previous)throw new Error('记录分页顺序异常，请刷新重试。');previous=item.id;}if(result.nextCursor!==(result.items.length===limit?previous:null))throw new Error('记录分页游标异常，请刷新重试。');return result;};
  while(items.length<maximum){const result=await page(Math.min(500,maximum-items.length));items.push(...result.items);if(result.items.length)cursor=result.items.at(-1)!.id;if(result.nextCursor===null){hasMore=false;break;}}
  // A full boundary page is ambiguous. Probe one without consuming it, so the
  // next batch starts at the exact last retained ID, including at 20,000.
  if(hasMore){const probe=await page(1);hasMore=probe.items.length===1;}
  return {items,cursor,hasMore};
}
export function scanCoverage(loaded:number,cursor:string,hasMore:boolean,before:ScanVersion|undefined,after:ScanVersion|undefined):ScanCoverage{
  const a=after||{count:0,fingerprint:'0'};const changed=!sameScanVersion(before,after)||(!hasMore&&loaded!==a.count)||loaded>a.count;return {loaded,total:a.count,hasMore,changed,cursor};
}
