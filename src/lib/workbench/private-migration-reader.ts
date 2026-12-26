import {createHash} from 'node:crypto';

export const CANONICAL_READER_SOURCE='https://reader.jintao.co.uk';
export const LOCAL_READER_SOURCE=CANONICAL_READER_SOURCE+'#local-database';
export const READER_TOPIC_FIELDS=['name','description','query_hints','enabled','sort_order','created_at','deleted_at','collection_interval_days'] as const;
export const READER_DIGEST_FIELDS=['headline','overview','status','generated_at','meta','notified_at'] as const;
export const READER_ITEM_FIELDS=['kind','item_group','title','summary','why_matters','source_url','author','published_at','engagement','score','original_excerpt','sort_order'] as const;
export type ReaderTopicField=typeof READER_TOPIC_FIELDS[number];
export type ReaderDigestField=typeof READER_DIGEST_FIELDS[number];
export type ReaderItemField=typeof READER_ITEM_FIELDS[number];
type Fields<K extends string>=Readonly<Partial<Record<K,string|null>>>;
export type MigrationReaderTopic={id:string;slug:string;fields:Fields<ReaderTopicField>};
export type MigrationReaderDigest={id:string;topic_id:string;digest_date:string;fields:Fields<ReaderDigestField>};
export type MigrationReaderItem={id:string;digest_id:string;fields:Fields<ReaderItemField>};
export type MigrationReaderContext={topics:readonly MigrationReaderTopic[];digests:readonly MigrationReaderDigest[];items:readonly MigrationReaderItem[]};
export type MigrationReaderMap={source_id:string;legacy_item_id:string;article_id:string;local_item_id:string|null;topic_slug:string;digest_date:string};
/** verified is an upstream capability fact, not a flag to copy from an uploaded file.
 * sha256 binds readerContextFingerprint(context); artifactSha256 is optional upstream
 * evidence only. This pure module cannot authenticate a file or its original exporter. */
export type TrustedReaderBaseline={verification:{verified:true;sourceId:typeof CANONICAL_READER_SOURCE;sha256:string;artifactSha256?:string;mode?:'unknown';sourceFingerprint?:string;targetDataSha256?:string;stableTargetFingerprint?:string;resolutions?:Readonly<Record<string,ReaderResolution>>};context:MigrationReaderContext};
export type ReaderResolution=
  |{kind:'keep-target'|'use-source'|'accept-editorial-change'|'preserve-private-unavailable'|'confirm-topic-availability';reason:string}
  |{kind:'set-topic-value';value:string|null;reason:string};
type ResolutionKind=ReaderResolution['kind'];
export type ReaderMigrationInput={source:MigrationReaderContext&{maps:readonly MigrationReaderMap[];articleIds:readonly string[]};target:MigrationReaderContext;baseline?:TrustedReaderBaseline;resolutions?:Readonly<Record<string,ReaderResolution>>};
export type ReaderKnownValue={known:false}|{known:true;value:string|null};
type Subject={type:'mapping';sourceId:string;legacyItemId:string;articleId:string}|{type:'topic';slug:string;field?:ReaderTopicField}|{type:'input';reference:string};
export type ReaderMigrationIssue={id:string;code:string;subject:Subject;evidenceSha256:string;allowedResolutions:ResolutionKind[];status:'blocked'|'resolved';resolution?:ReaderResolution;resolutionError?:'not_allowed'|'invalid_value'};
export type ReaderTopicFieldPlan={field:ReaderTopicField;baseline:ReaderKnownValue;source:ReaderKnownValue;target:ReaderKnownValue;desired:ReaderKnownValue;decision:'agreed'|'source-only'|'target-only'|'resolved'|'conflict'|'retain-target-created-at';issueId?:string};
export type ReaderTopicPlan={slug:string;sourceId:string|null;targetId:string|null;needsAllocation:boolean;action:'retain-target'|'merge-proposed'|'create-proposed'|'blocked';fields:ReaderTopicFieldPlan[];availabilityIssueId?:string};
export type ReaderProjection={status:'available'|'unavailable'|'blocked';readerHref:string|null;canonicalLegacyHref:string|null;reasonCode:string};
/** observedProjection is review evidence; projection/outcome describe the proposed final state.
 * An eventual transactional applier must require canApply, revalidate the target fingerprint,
 * allocate new topic IDs and consume only the planned projection. This module never applies. */
export type ReaderMappingPlan={sourceId:string;legacyItemId:string;articleId:string;sourceLocalItemId:string|null;targetLocalItemId:string|null;outcome:'mapped'|'unavailable'|'blocked';observedProjection:ReaderProjection;projection:ReaderProjection;issueIds:string[]};
export type ReaderMigrationPlan={
  format:'reader-private-migration-plan/1';canApply:boolean;planSha256:string;
  sourceContextSha256:string;targetContextSha256:string;baselineContextSha256:string|null;
  issues:ReaderMigrationIssue[];mappings:ReaderMappingPlan[];topics:ReaderTopicPlan[];
  publicEditionsPolicy:'preserve-target';
  syncRebuild:{strategy:'rebuild-from-target-public-editions';bootstrap_cursor:'0';bootstrap_complete:false;lease_token:null;lease_until:null;sourceDigestCursors:'do-not-restore';queue:{digest_id:string;version:'1';processed_version:'0';item_cursor:'0'}[];nextRunAt:null;lastSuccessAt:null};
  archivePolicy:{sourceReaderContext:'retain-complete';generation_runs:'retain-source-archive-do-not-merge';page_views:'retain-source-archive-do-not-merge';page_dwells:'retain-source-archive-do-not-merge';privateRecordsHistoryIdempotency:'preserve-verbatim';sourceOnlyDigestIds:string[]};
};
type PlanningErrorCode='invalid_input'|'limit_exceeded'|'invalid_resolution'|'baseline_proof_invalid'|'baseline_hash_mismatch';
export class ReaderMigrationPlanningError extends Error {
  constructor(readonly code:PlanningErrorCode){super('Reader migration plan could not be prepared ('+code+').');this.name='ReaderMigrationPlanningError';}
  toJSON(){return {code:this.code};}
}
const fail=(code:PlanningErrorCode):never=>{throw new ReaderMigrationPlanningError(code);};
function check(value:unknown,code:PlanningErrorCode='invalid_input'):asserts value{if(!value)fail(code);}
function record(value:unknown):asserts value is Record<string,unknown>{check(value&&typeof value==='object'&&!Array.isArray(value));check([null,Object.prototype].includes(Object.getPrototypeOf(value)));const properties=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(properties).every(key=>typeof key==='string'&&properties[key].enumerable&&Object.hasOwn(properties[key],'value')));}
function exactKeys(value:unknown,keys:readonly string[]):asserts value is Record<string,unknown>{record(value);check(Reflect.ownKeys(value).every(key=>typeof key==='string'&&keys.includes(key)));}
const text=(value:unknown,maximum=2*1024*1024):value is string=>typeof value==='string'&&Buffer.byteLength(value)<=maximum;
const id=(value:unknown):value is string=>typeof value==='string'&&/^[1-9]\d{0,9}$/.test(value)&&BigInt(value)<=2147483647n;
const privateId=(value:unknown):value is string=>typeof value==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(value);
const slug=(value:unknown):value is string=>typeof value==='string'&&/^[a-z0-9][a-z0-9_-]{0,79}$/.test(value);
const date=(value:unknown):value is string=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value+'T00:00:00Z'))&&new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
function timestamp(value:string){
  const parts=value.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/);
  if(!parts||!date(parts[1])||BigInt(parts[2])>23n||BigInt(parts[3])>59n||BigInt(parts[4])>59n)return null;
  const zone=parts[6]==='Z'?'+00:00':parts[6].length===3?parts[6]+':00':parts[6].length===5?parts[6].slice(0,3)+':'+parts[6].slice(3):parts[6];
  if(BigInt(zone.slice(1,3))>14n||BigInt(zone.slice(4))>59n)return null;
  const milliseconds=Date.parse(parts[1]+'T'+parts[2]+':'+parts[3]+':'+parts[4]+zone);if(!Number.isFinite(milliseconds))return null;
  return (BigInt(milliseconds)*1000n+BigInt((parts[5]||'').padEnd(6,'0'))).toString();
}
function topicValue(field:ReaderTopicField,value:unknown){
  if(field==='deleted_at')return value===null||text(value)&&timestamp(value)!==null;
  if(!text(value))return false;
  if(field==='enabled')return value==='true'||value==='false';
  if(field==='sort_order')return /^(?:0|-?[1-9]\d{0,9})$/.test(value)&&BigInt(value)>=-2147483648n&&BigInt(value)<=2147483647n;
  if(field==='collection_interval_days')return /^[1-9]\d{0,2}$/.test(value)&&BigInt(value)<=365n;
  if(field==='created_at')return timestamp(value)!==null;
  return true;
}
const compareId=(a:string,b:string)=>a.length-b.length||(a<b?-1:a>b?1:0);
const compareText=(a:string,b:string)=>a<b?-1:a>b?1:0;
function stable(value:unknown):string{
  if(Array.isArray(value))return '['+value.map(stable).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+stable((value as Record<string,unknown>)[key])).join(',')+'}';
  const encoded=JSON.stringify(value);check(encoded!==undefined);return encoded;
}
const hash=(value:unknown)=>createHash('sha256').update(stable(value)).digest('hex');
function known(fields:Fields<string>|undefined,key:string):ReaderKnownValue{return fields&&Object.hasOwn(fields,key)?{known:true,value:fields[key]!}:{known:false};}
const same=(a:ReaderKnownValue,b:ReaderKnownValue)=>a.known&&b.known&&a.value===b.value;
function validateFields(value:unknown,allowed:readonly string[],complete:boolean,validate:(key:string,value:unknown)=>boolean){
  exactKeys(value,allowed);if(complete)check(allowed.every(key=>Object.hasOwn(value,key)));
  for(const [key,entry]of Object.entries(value))check(validate(key,entry));
}
function validateContext(input:MigrationReaderContext,complete:boolean):MigrationReaderContext {
  exactKeys(input,['topics','digests','items']);for(const key of ['topics','digests','items'] as const)check(Array.isArray(input[key]));
  check(input.topics.length+input.digests.length+input.items.length<=1_000_000,'limit_exceeded');
  const topics=new Map<string,MigrationReaderTopic>(),slugs=new Set<string>(),digests=new Map<string,MigrationReaderDigest>(),editions=new Set<string>(),items=new Set<string>();
  for(const row of input.topics){exactKeys(row,['id','slug','fields']);check(id(row.id)&&slug(row.slug)&&!topics.has(row.id)&&!slugs.has(row.slug));validateFields(row.fields,READER_TOPIC_FIELDS,complete,(key,value)=>topicValue(key as ReaderTopicField,value));topics.set(row.id,row);slugs.add(row.slug);}
  for(const row of input.digests){exactKeys(row,['id','topic_id','digest_date','fields']);check(id(row.id)&&id(row.topic_id)&&topics.has(row.topic_id)&&date(row.digest_date)&&!digests.has(row.id));const edition=row.topic_id+':'+row.digest_date;check(!editions.has(edition));editions.add(edition);
    validateFields(row.fields,READER_DIGEST_FIELDS,complete,(key,value)=>key==='notified_at'?value===null||text(value)&&timestamp(value)!==null:key==='generated_at'?text(value)&&timestamp(value)!==null:text(value));digests.set(row.id,row);
  }
  for(const row of input.items){exactKeys(row,['id','digest_id','fields']);check(id(row.id)&&id(row.digest_id)&&digests.has(row.digest_id)&&!items.has(row.id));items.add(row.id);
    validateFields(row.fields,READER_ITEM_FIELDS,complete,(key,value)=>key==='published_at'?value===null||text(value)&&timestamp(value)!==null:key==='sort_order'?text(value)&&/^(?:0|-?[1-9]\d{0,9})$/.test(value)&&BigInt(value)>=-2147483648n&&BigInt(value)<=2147483647n:text(value));
  }
  return {topics:[...input.topics].sort((a,b)=>compareId(a.id,b.id)),digests:[...input.digests].sort((a,b)=>compareId(a.id,b.id)),items:[...input.items].sort((a,b)=>compareId(a.id,b.id))};
}
/** Hash the complete validated logical payload, including all known fields and explicit nulls. */
export function readerContextFingerprint(input:MigrationReaderContext){try{return hash(validateContext(input,false));}catch(error){throw error instanceof ReaderMigrationPlanningError?new ReaderMigrationPlanningError(error.code):new ReaderMigrationPlanningError('invalid_input');}}
type ItemContext={item:MigrationReaderItem;digest:MigrationReaderDigest;topic:MigrationReaderTopic};
function index(context:MigrationReaderContext){
  const topics=new Map(context.topics.map(row=>[row.id,row])),digests=new Map(context.digests.map(row=>[row.id,row])),items=new Map<string,ItemContext>();
  for(const item of context.items){const digest=digests.get(item.digest_id)!;items.set(item.id,{item,digest,topic:topics.get(digest.topic_id)!});}
  return {topics,digests,items,bySlug:new Map(context.topics.map(row=>[row.slug,row]))};
}
const semanticFields=['title','source_url','summary','why_matters','original_excerpt','author','published_at','kind','item_group'] as const;
const editorialFields=['title','summary','why_matters','original_excerpt','author','published_at','kind','item_group'] as const;
function valueForIdentity(row:MigrationReaderItem,field:ReaderItemField){const value=known(row.fields,field);return value.known&&field==='published_at'&&typeof value.value==='string'?{known:true,value:timestamp(value.value)}:value;}
function semantic(context:ItemContext){return {slug:context.topic.slug,date:context.digest.digest_date,fields:Object.fromEntries(semanticFields.map(field=>[field,valueForIdentity(context.item,field)]))};}
function semanticComplete(context:ItemContext){return semanticFields.every(field=>known(context.item.fields,field).known)&&!![context.item.fields.summary,context.item.fields.original_excerpt,context.item.fields.why_matters].find(value=>typeof value==='string'&&value.trim());}
function strongURL(value:unknown){
  if(typeof value!=='string'||!value)return false;
  try{const url=new URL(value);if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname==='/')return false;
    if(['x.com','www.x.com','twitter.com','www.twitter.com'].includes(url.hostname))return /\/(?:status|article)\/[0-9]+(?:\/|$)/.test(url.pathname);
    if(url.hostname==='github.com')return /\/(?:issues|pull|commit|releases\/tag)\//.test(url.pathname);return true;
  }catch{return false;}
}
function immutableIdentity(context:ItemContext){return {slug:context.topic.slug,date:context.digest.digest_date,url:known(context.item.fields,'source_url')};}
function publication(context:ItemContext){return context.topic.fields.deleted_at===null&&context.digest.fields.status==='ready';}
const readerHref=(slug:string,date:string,itemId:string)=>'/daily?topic='+encodeURIComponent(slug)+'&date='+date+'#item-'+itemId;
const legacyHref=(map:MigrationReaderMap)=>map.source_id===CANONICAL_READER_SOURCE?CANONICAL_READER_SOURCE+readerHref(map.topic_slug,map.digest_date,map.legacy_item_id):null;

/** Pure planning only. It never writes SQL, rewrites private records or authorises cutover. */
export function planPrivateReaderMigration(input:ReaderMigrationInput):ReaderMigrationPlan {
  try{
    exactKeys(input,['source','target','baseline','resolutions']);for(const optional of ['baseline','resolutions'] as const)if(Object.hasOwn(input,optional))check(input[optional]!==undefined&&input[optional]!==null);exactKeys(input.source,['topics','digests','items','maps','articleIds']);
    const source=validateContext({topics:input.source.topics,digests:input.source.digests,items:input.source.items},true),target=validateContext(input.target,true);
    check(Array.isArray(input.source.maps)&&Array.isArray(input.source.articleIds));check(input.source.maps.length<=1_000_000&&input.source.articleIds.length<=1_000_000,'limit_exceeded');
    const articleIds=new Set<string>();for(const value of input.source.articleIds){check(privateId(value)&&!articleIds.has(value));articleIds.add(value);}
    const mappingKeys=new Set<string>();for(const map of input.source.maps){exactKeys(map,['source_id','legacy_item_id','article_id','local_item_id','topic_slug','digest_date']);check(text(map.source_id,200)&&id(map.legacy_item_id)&&privateId(map.article_id)&&articleIds.has(map.article_id)&&(map.local_item_id===null||id(map.local_item_id))&&slug(map.topic_slug)&&date(map.digest_date));const key=map.source_id+':'+map.legacy_item_id;check(!mappingKeys.has(key));mappingKeys.add(key);}
    let baseline:MigrationReaderContext|undefined,baselineContextSha256:string|null=null,unknownBaseline=false;
    if(input.baseline){exactKeys(input.baseline,['verification','context']);exactKeys(input.baseline.verification,['verified','sourceId','sha256','artifactSha256','mode','sourceFingerprint','targetDataSha256','stableTargetFingerprint','resolutions']);const proof=input.baseline.verification;
      check(proof.verified===true&&proof.sourceId===CANONICAL_READER_SOURCE&&/^[a-f0-9]{64}$/.test(proof.sha256)&&(!Object.hasOwn(proof,'artifactSha256')||typeof proof.artifactSha256==='string'&&/^[a-f0-9]{64}$/.test(proof.artifactSha256)),'baseline_proof_invalid');baseline=validateContext(input.baseline.context,false);baselineContextSha256=hash(baseline);check(proof.sha256===baselineContextSha256,'baseline_hash_mismatch');
      unknownBaseline=proof.mode==='unknown';if(unknownBaseline)check(!proof.artifactSha256&&baseline.topics.length===0&&baseline.digests.length===0&&baseline.items.length===0&&[proof.sourceFingerprint,proof.targetDataSha256,proof.stableTargetFingerprint].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)),'baseline_proof_invalid');else check(!Object.hasOwn(proof,'mode')&&!Object.hasOwn(proof,'resolutions')&&!Object.hasOwn(proof,'sourceFingerprint')&&!Object.hasOwn(proof,'targetDataSha256')&&!Object.hasOwn(proof,'stableTargetFingerprint'),'baseline_proof_invalid');
    }
    if(unknownBaseline&&input.resolutions)check(hash(input.resolutions)===hash(input.baseline!.verification.resolutions||{}),'invalid_resolution');const resolutions=unknownBaseline?input.baseline!.verification.resolutions||{}:input.resolutions||{};record(resolutions);check(Object.keys(resolutions).length<=10_000,'limit_exceeded');
    for(const [key,value]of Object.entries(resolutions)){check(/^reader-issue-[a-f0-9]{32}$/.test(key),'invalid_resolution');exactKeys(value,value?.kind==='set-topic-value'?['kind','value','reason']:['kind','reason']);check(['keep-target','use-source','set-topic-value','accept-editorial-change','preserve-private-unavailable','confirm-topic-availability'].includes(value.kind)&&text(value.reason,2000)&&!!value.reason.trim(),'invalid_resolution');if(value.kind==='set-topic-value')check(value.value===null||text(value.value),'invalid_resolution');}
    const sourceIndex=index(source),targetIndex=index(target),baseIndex=baseline?index(baseline):undefined;
    const sourceContextSha256=hash(source),targetContextSha256=hash(target),issues:ReaderMigrationIssue[]=[],used=new Set<string>();
    const addIssue=(code:string,subject:Subject,evidence:unknown,allowed:ResolutionKind[],valid?:(resolution:ReaderResolution)=>boolean)=>{
      const baselineVerification=unknownBaseline?Object.fromEntries(Object.entries(input.baseline!.verification).filter(([k])=>k!=='resolutions')):input.baseline?.verification||null;
      check(issues.length<10_000,'limit_exceeded');const evidenceSha256=hash({baselineVerification,evidence}),id='reader-issue-'+hash({code,subject,evidenceSha256}).slice(0,32),resolution=resolutions[id];
      const issue:ReaderMigrationIssue={id,code,subject,evidenceSha256,allowedResolutions:[...allowed],status:'blocked'};
      if(resolution){used.add(id);if(!allowed.includes(resolution.kind))issue.resolutionError='not_allowed';else if(valid&&!valid(resolution))issue.resolutionError='invalid_value';else{issue.status='resolved';issue.resolution={...resolution};}}
      issues.push(issue);return issue;
    };
    const topics:ReaderTopicPlan[]=[];
    const topicSlugs=[...new Set([...source.topics.map(row=>row.slug),...target.topics.map(row=>row.slug)])].sort(compareText);
    for(const key of topicSlugs){
      const from=sourceIndex.bySlug.get(key),to=targetIndex.bySlug.get(key),base=baseIndex?.bySlug.get(key);let blocked=false;
      let recreate:ReaderMigrationIssue|undefined;if(from&&!to&&(base||unknownBaseline)){recreate=addIssue('target_topic_missing',{type:'topic',slug:key},{source:from,baseline:base||null,target:null},['use-source']);blocked=recreate.status!=='resolved';}
      if(!from&&to&&unknownBaseline){const issue=addIssue('source_topic_missing',{type:'topic',slug:key},{source:null,baseline:null,target:to},['keep-target']);blocked=issue.status!=='resolved';}
      const fields:ReaderTopicFieldPlan[]=READER_TOPIC_FIELDS.map(field=>{
        const a=known(from?.fields,field),b=known(to?.fields,field),original=known(base?.fields,field);
        if(!from)return {field,source:a,target:b,baseline:original,desired:b,decision:'target-only'};
        if(!to)return {field,source:a,target:b,baseline:original,desired:a,decision:blocked?'conflict':'source-only',...(recreate?{issueId:recreate.id}:{})};
        if(same(a,b))return {field,source:a,target:b,baseline:original,desired:b,decision:'agreed'};
        if(field==='created_at'&&!unknownBaseline)return {field,source:a,target:b,baseline:original,desired:b,decision:'retain-target-created-at'};
        if(same(a,original))return {field,source:a,target:b,baseline:original,desired:b,decision:'target-only'};
        if(same(b,original))return {field,source:a,target:b,baseline:original,desired:a,decision:'source-only'};
        const issue=addIssue(original.known?'topic_field_conflict':'topic_base_field_unknown',{type:'topic',slug:key,field},{source:a,target:b,baseline:original,sourceTopicId:from.id,targetTopicId:to.id},field==='created_at'?['keep-target']:['keep-target','use-source','set-topic-value'],resolution=>resolution.kind!=='set-topic-value'||topicValue(field,resolution.value));
        if(issue.status!=='resolved'){blocked=true;return {field,source:a,target:b,baseline:original,desired:{known:false},decision:'conflict',issueId:issue.id};}
        const decision=issue.resolution!,desired=decision.kind==='keep-target'?b:decision.kind==='use-source'?a:{known:true as const,value:decision.kind==='set-topic-value'?decision.value:null};
        return {field,source:a,target:b,baseline:original,desired,decision:'resolved',issueId:issue.id};
      });
      let availability:ReaderMigrationIssue|undefined;const deleted=fields.find(field=>field.field==='deleted_at')!;
      if(to&&deleted.desired.known&&!same(deleted.desired,deleted.target)){
        availability=addIssue('topic_public_availability_change',{type:'topic',slug:key,field:'deleted_at'},{baseline:deleted.baseline,source:deleted.source,target:deleted.target,desired:deleted.desired,sourceTopicId:from?.id||null,targetTopicId:to.id},['confirm-topic-availability']);
        if(availability.status!=='resolved')blocked=true;
      }
      topics.push({slug:key,sourceId:from?.id||null,targetId:to?.id||null,needsAllocation:!to,action:blocked?'blocked':!to?'create-proposed':fields.some(field=>field.decision==='source-only'||field.decision==='resolved'&&!same(field.desired,field.target))?'merge-proposed':'retain-target',fields,...(availability?{availabilityIssueId:availability.id}:{})});
    }
    const targetSemantic=new Map<string,ItemContext[]>();for(const context of targetIndex.items.values())if(semanticComplete(context)){const identity=hash(semantic(context)),existing=targetSemantic.get(identity)||[];existing.push(context);targetSemantic.set(identity,existing);}
    const mappings:ReaderMappingPlan[]=[];
    const orderedMaps=[...input.source.maps].sort((a,b)=>compareText(a.source_id,b.source_id)||compareId(a.legacy_item_id,b.legacy_item_id));
    for(const map of orderedMaps){
      const pending:ReaderProjection={status:'blocked',readerHref:null,canonicalLegacyHref:legacyHref(map),reasonCode:'unresolved'};
      const subject:Subject={type:'mapping',sourceId:map.source_id,legacyItemId:map.legacy_item_id,articleId:map.article_id},entry:ReaderMappingPlan={sourceId:map.source_id,legacyItemId:map.legacy_item_id,articleId:map.article_id,sourceLocalItemId:map.local_item_id,targetLocalItemId:null,outcome:'blocked',observedProjection:{...pending},projection:{...pending},issueIds:[]};
      const observe=(context:ItemContext|undefined)=>{entry.observedProjection={status:context&&publication(context)?'available':'unavailable',readerHref:context&&publication(context)?readerHref(context.topic.slug,context.digest.digest_date,context.item.id):null,canonicalLegacyHref:legacyHref(map),reasonCode:context?publication(context)?'observed_target_public':'observed_target_not_public':'observed_target_missing'};};
      const own=(code:string,evidence:unknown,allowed:ResolutionKind[]=[])=>{const issue=addIssue(code,subject,{map,...(evidence as object)},allowed);entry.issueIds.push(issue.id);entry.projection.reasonCode=code;return issue;};
      const unavailable=(code:string,evidence:unknown)=>{const issue=own(code,evidence,['preserve-private-unavailable']);if(issue.status==='resolved'){entry.outcome='unavailable';entry.projection.status='unavailable';}return issue.status==='resolved';};
      const from=map.local_item_id===null?undefined:sourceIndex.items.get(map.local_item_id);
      let destination:ItemContext|undefined;
      if(from&&(from.topic.slug!==map.topic_slug||from.digest.digest_date!==map.digest_date)){own('source_map_context_mismatch',{source:from});mappings.push(entry);continue;}
      if(map.local_item_id!==null&&!from){own('source_local_item_missing',{sourceLocalId:map.local_item_id});mappings.push(entry);continue;}
      if(map.source_id===CANONICAL_READER_SOURCE){
        if(unknownBaseline){destination=targetIndex.items.get(map.legacy_item_id);if(!from||!destination||from.topic.slug!==map.topic_slug||destination.topic.slug!==map.topic_slug||from.digest.digest_date!==map.digest_date||destination.digest.digest_date!==map.digest_date||!semanticComplete(from)||!semanticComplete(destination)||hash(semantic(from))!==hash(semantic(destination))){own('canonical_unknown_baseline_unmatched',{source:from||null,target:destination||null},[]);mappings.push(entry);continue;}observe(destination);}
        else {
        const original=baseIndex?.items.get(map.legacy_item_id);
        if(!baseIndex||!original){own('canonical_baseline_missing',{baselineItem:original||null});mappings.push(entry);continue;}
        if(original.topic.slug!==map.topic_slug||original.digest.digest_date!==map.digest_date){own('canonical_baseline_context_mismatch',{baseline:original});mappings.push(entry);continue;}
        destination=targetIndex.items.get(map.legacy_item_id);
        let conflict=false,identityConflict=false;
        for(const [side,context]of [['source',from],['target',destination]] as const){
          if(!context)continue;
          if(hash(immutableIdentity(context))!==hash(immutableIdentity(original))){own('canonical_identity_mismatch',{side,baseline:original,observed:context});conflict=true;identityConflict=true;continue;}
          // A generic/absent URL cannot authorise arbitrary editorial replacement of an old link.
          if(!strongURL(original.item.fields.source_url)&&(!semanticComplete(original)||!semanticComplete(context)||hash(semantic(original))!==hash(semantic(context)))){own('canonical_weak_identity',{side,baseline:original,observed:context});conflict=true;identityConflict=true;continue;}
          const changed=editorialFields.filter(field=>hash(valueForIdentity(context.item,field))!==hash(valueForIdentity(original.item,field)));
          if(changed.length){
            const issue=own('canonical_editorial_change',{side,changedFields:changed,baseline:original,observed:context},['accept-editorial-change']);if(issue.status!=='resolved')conflict=true;
          }
        }
        if(!identityConflict)observe(destination);
        if(conflict){mappings.push(entry);continue;}
        if(!destination){unavailable('canonical_target_missing',{baseline:original,target:null});mappings.push(entry);continue;}
        }
      }else if(map.source_id===LOCAL_READER_SOURCE){
        if(!from){unavailable('local_source_unavailable',{source:null});mappings.push(entry);continue;}
        if(!semanticComplete(from)){own('local_identity_incomplete',{source:from});mappings.push(entry);continue;}
        const candidates=targetSemantic.get(hash(semantic(from)))||[];
        if(candidates.length>1){own('local_target_ambiguous',{source:from,candidates:[...candidates].sort((a,b)=>compareId(a.item.id,b.item.id))});mappings.push(entry);continue;}
        if(!candidates.length){observe(undefined);unavailable('local_target_missing',{source:from,target:null});mappings.push(entry);continue;}destination=candidates[0];observe(destination);
      }else{own('unsupported_reader_namespace',{namespaceSha256:hash(map.source_id)});mappings.push(entry);continue;}
      const desiredTopic=topics.find(topic=>topic.slug===destination.topic.slug)!;const desiredDeleted=desiredTopic.fields.find(field=>field.field==='deleted_at')!.desired;
      if(desiredTopic.action==='blocked'||!desiredDeleted.known){entry.projection.reasonCode='topic_plan_unresolved';entry.issueIds.push(...issues.filter(issue=>issue.subject.type==='topic'&&issue.subject.slug===destination!.topic.slug&&issue.status==='blocked').map(issue=>issue.id));mappings.push(entry);continue;}
      if(desiredDeleted.value!==null||destination.digest.fields.status!=='ready'){
        if(desiredTopic.availabilityIssueId&&desiredDeleted.value!==null&&destination.digest.fields.status==='ready'){
          entry.outcome='unavailable';entry.projection={status:'unavailable',readerHref:null,canonicalLegacyHref:legacyHref(map),reasonCode:'confirmed_planned_topic_not_public'};entry.issueIds.push(desiredTopic.availabilityIssueId);
        }else unavailable('target_not_public',{target:destination,desiredDeleted});mappings.push(entry);continue;
      }
      entry.outcome='mapped';entry.targetLocalItemId=destination.item.id;entry.projection={status:'available',readerHref:readerHref(destination.topic.slug,destination.digest.digest_date,destination.item.id),canonicalLegacyHref:legacyHref(map),reasonCode:'verified_mapping'};mappings.push(entry);
    }
    const destinationGroups=new Map<string,ReaderMappingPlan[]>();for(const mapping of mappings)if(mapping.outcome==='mapped'){const group=destinationGroups.get(mapping.targetLocalItemId!)||[];group.push(mapping);destinationGroups.set(mapping.targetLocalItemId!,group);}
    for(const group of destinationGroups.values())if(new Set(group.map(row=>row.articleId)).size>1)for(const mapping of group){const issue=addIssue('target_mapping_article_conflict',{type:'mapping',sourceId:mapping.sourceId,legacyItemId:mapping.legacyItemId,articleId:mapping.articleId},{targetItemId:mapping.targetLocalItemId,articleIds:group.map(row=>row.articleId).sort(compareText)},[]);mapping.issueIds.push(issue.id);mapping.outcome='blocked';mapping.targetLocalItemId=null;mapping.projection={...mapping.projection,status:'blocked',readerHref:null,reasonCode:'target_mapping_article_conflict'};}
    for(const key of Object.keys(resolutions).sort(compareText))if(!used.has(key))addIssue('stale_resolution',{type:'input',reference:key},{resolutionId:key},[]);
    issues.sort((a,b)=>compareText(a.id,b.id));
    const canApply=issues.every(issue=>issue.status==='resolved');
    // A reviewable observed link is separate from a final link that an apply consumer can use.
    if(!canApply)for(const mapping of mappings)if(mapping.projection.status==='available'){mapping.outcome='blocked';mapping.targetLocalItemId=null;mapping.projection={...mapping.projection,status:'blocked',readerHref:null,reasonCode:'plan_unresolved'};}
    const targetEditions=new Set(target.digests.map(row=>targetIndex.topics.get(row.topic_id)!.slug+':'+row.digest_date));
    const withoutHash:Omit<ReaderMigrationPlan,'planSha256'>={format:'reader-private-migration-plan/1',canApply,sourceContextSha256,targetContextSha256,baselineContextSha256,issues,mappings,topics,publicEditionsPolicy:'preserve-target',syncRebuild:{strategy:'rebuild-from-target-public-editions',bootstrap_cursor:'0',bootstrap_complete:false,lease_token:null,lease_until:null,sourceDigestCursors:'do-not-restore',queue:target.digests.map(row=>({digest_id:row.id,version:'1',processed_version:'0',item_cursor:'0'})),nextRunAt:null,lastSuccessAt:null},archivePolicy:{sourceReaderContext:'retain-complete',generation_runs:'retain-source-archive-do-not-merge',page_views:'retain-source-archive-do-not-merge',page_dwells:'retain-source-archive-do-not-merge',privateRecordsHistoryIdempotency:'preserve-verbatim',sourceOnlyDigestIds:source.digests.filter(row=>!targetEditions.has(sourceIndex.topics.get(row.topic_id)!.slug+':'+row.digest_date)).map(row=>row.id)}};
    return {...withoutHash,planSha256:hash(withoutHash)};
  }catch(error){throw error instanceof ReaderMigrationPlanningError?new ReaderMigrationPlanningError(error.code):new ReaderMigrationPlanningError('invalid_input');}
}
