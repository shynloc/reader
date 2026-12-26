/** Public project material only. Chat, status and platform edits do not change it. */
export type SourceSnapshot={title:string;body:string;context:unknown};
export type SourceRecord={id:string;revision:number;data:Record<string,unknown>};
export type SourceBaseline={
  schemaVersion:1;projectId:string;projectRevision:number;capturedAt:string;
  fingerprint:string;snapshot:SourceSnapshot;
  action:'derived'|'established'|'accepted'|'rebuilt';
};
export type BaselineComparison={
  status:'missing'|'invalid'|'current'|'changed';baseline:SourceBaseline|null;
  current:SourceSnapshot;currentFingerprint:string;changedFields:(keyof SourceSnapshot)[];
};
export type DraftHistoryVersion={id:string;title:string;body:string;at:string;reason:string};
const text=(value:unknown)=>typeof value==='string'?value:'';
const isObject=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);

/** JSON object ordering is not a material change; array ordering is. */
export function canonicalSourceJSON(value:unknown):string{
  if(value===null||typeof value!=='object')return JSON.stringify(value??null);
  if(Array.isArray(value))return '['+value.map(canonicalSourceJSON).join(',')+']';
  return '{'+Object.keys(value).sort().filter(key=>(value as Record<string,unknown>)[key]!==undefined).map(key=>JSON.stringify(key)+':'+canonicalSourceJSON((value as Record<string,unknown>)[key])).join(',')+'}';
}
export function sourceSnapshot(data:Record<string,unknown>):SourceSnapshot{
  return {title:text(data.title),body:text(data.body),context:JSON.parse(canonicalSourceJSON(data.context??''))};
}
export function sourceContextText(context:unknown):string{
  return typeof context==='string'?context:JSON.stringify(JSON.parse(canonicalSourceJSON(context??'')),null,2);
}
export async function sourceFingerprint(snapshot:SourceSnapshot):Promise<string>{
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonicalSourceJSON(snapshot)));
  return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
}
export function readSourceBaseline(value:unknown,projectId:string):SourceBaseline|null{
  if(!isObject(value)||value.schemaVersion!==1||value.projectId!==projectId||!Number.isInteger(value.projectRevision)||Number(value.projectRevision)<1||typeof value.capturedAt!=='string'||!Number.isFinite(Date.parse(value.capturedAt))||typeof value.fingerprint!=='string'||!/^sha256:[a-f0-9]{64}$/.test(value.fingerprint)||!isObject(value.snapshot)||typeof value.snapshot.title!=='string'||typeof value.snapshot.body!=='string'||!Object.hasOwn(value.snapshot,'context')||!['derived','established','accepted','rebuilt'].includes(text(value.action)))return null;
  return value as unknown as SourceBaseline;
}
export async function createSourceBaseline(source:SourceRecord,action:SourceBaseline['action']='derived',capturedAt=new Date().toISOString()):Promise<SourceBaseline>{
  if(!source.id||!Number.isInteger(source.revision)||source.revision<1)throw new Error('来源项目缺少有效修订，无法记录资料基线。');
  const snapshot=sourceSnapshot(source.data);
  return {schemaVersion:1,projectId:source.id,projectRevision:source.revision,capturedAt,fingerprint:'sha256:'+await sourceFingerprint(snapshot),snapshot,action};
}
export async function compareSourceBaseline(value:unknown,source:SourceRecord):Promise<BaselineComparison>{
  const current=sourceSnapshot(source.data),currentFingerprint='sha256:'+await sourceFingerprint(current);
  const baseline=readSourceBaseline(value,source.id);
  if(!baseline||baseline.projectRevision>source.revision)return {status:value==null?'missing':'invalid',baseline:null,current,currentFingerprint,changedFields:[]};
  if(baseline.fingerprint!=='sha256:'+await sourceFingerprint(baseline.snapshot))return {status:'invalid',baseline:null,current,currentFingerprint,changedFields:[]};
  const changedFields=(['title','body','context'] as const).filter(key=>canonicalSourceJSON(baseline.snapshot[key])!==canonicalSourceJSON(current[key]));
  return {status:changedFields.length?'changed':'current',baseline,current,currentFingerprint,changedFields};
}

/** Fast inline recovery is bounded; authoritative full revisions live on the server. */
export function withBoundedDraftHistory<T extends Record<string,unknown>>(data:T,history:DraftHistoryVersion[],maxRecordBytes=1_250_000,maxHistoryBytes=240_000):T&{history:DraftHistoryVersion[]}{
  const encode=new TextEncoder(),base={...data,history:[] as DraftHistoryVersion[]};
  let remaining=Math.max(0,Math.min(maxHistoryBytes,maxRecordBytes-encode.encode(JSON.stringify(base)).byteLength)),used=0;
  const kept:DraftHistoryVersion[]=[];
  for(const version of history.slice(-40).reverse()){
    const bytes=encode.encode(JSON.stringify(version)).byteLength+1;
    if(used+bytes>remaining)continue;
    kept.unshift(version);used+=bytes;
  }
  return {...data,history:kept};
}

/** Returns variant data only; frozen publication tasks are outside this operation. */
export async function applySourceBaseline(data:Record<string,unknown>,source:SourceRecord,mode:'accept'|'rebuild',options:{at?:string;historyId?:string}={}):Promise<Record<string,unknown>>{
  if(data.projectId!==source.id)throw new Error('平台稿与来源项目不匹配。');
  const old=await compareSourceBaseline(data.sourceBaseline,source);
  const action=mode==='rebuild'?'rebuilt':old.baseline?'accepted':'established';
  const baseline=await createSourceBaseline(source,action,options.at);
  const history=Array.isArray(data.history)?data.history.filter((item):item is DraftHistoryVersion=>isObject(item)&&typeof item.body==='string'&&typeof item.title==='string'&&typeof item.id==='string'&&typeof item.at==='string'&&typeof item.reason==='string'):[];
  if(mode==='rebuild'&&(text(data.title)!==baseline.snapshot.title||text(data.body)!==baseline.snapshot.body)&&(text(data.title)||text(data.body))){
    history.push({id:options.historyId||crypto.randomUUID(),title:text(data.title),body:text(data.body),at:options.at||new Date().toISOString(),reason:'采用项目源稿重建平台正文前版本'});
  }
  return withBoundedDraftHistory({...data,sourceBaseline:baseline,...(mode==='rebuild'?{title:baseline.snapshot.title,body:baseline.snapshot.body}:{})},history);
}
