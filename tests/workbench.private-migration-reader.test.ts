import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CANONICAL_READER_SOURCE,LOCAL_READER_SOURCE,ReaderMigrationPlanningError,planPrivateReaderMigration,readerContextFingerprint,type MigrationReaderContext,type MigrationReaderTopic,type MigrationReaderDigest,type MigrationReaderItem,type MigrationReaderMap,type ReaderMigrationInput,type ReaderMigrationPlan,type ReaderResolution} from '../src/lib/workbench/private-migration-reader';

const clone=<T>(value:T):T=>structuredClone(value);
const at='2026-10-28T08:43:41.123456Z';
const article='58047c9f-f5bd-4698-9d04-ad6846089127';
function topic(id='1',slug='ai',fields:Partial<MigrationReaderTopic['fields']>={}):MigrationReaderTopic {
  return {id,slug,fields:{name:'AI',description:'行业',query_hints:'agent, inference',enabled:'true',sort_order:'-3',created_at:at,deleted_at:null,collection_interval_days:'2',...fields}};
}
function digest(id='10',topic_id='1',digest_date='2026-10-28',fields:Partial<MigrationReaderDigest['fields']>={}):MigrationReaderDigest {
  return {id,topic_id,digest_date,fields:{headline:'晨报',overview:'行业动态',status:'ready',generated_at:at,meta:'{"large":900719925474099312345}',notified_at:null,...fields}};
}
function item(id='9001',digest_id='10',fields:Partial<MigrationReaderItem['fields']>={}):MigrationReaderItem {
  return {id,digest_id,fields:{kind:'news',item_group:'quality',title:'模型推理新进展',summary:'这是实际内容语义夹具，不是只按标题判断。',why_matters:'影响推理成本。',source_url:'https://example.test/articles/inference',author:'Author',published_at:at,engagement:'{"views":900719925474099312345}',score:'9.25',original_excerpt:'引文\n第二行',sort_order:'-1',...fields}};
}
function context(topicId='1',digestId='10',itemId='9001'):MigrationReaderContext {
  return {topics:[topic(topicId)],digests:[digest(digestId,topicId)],items:[item(itemId,digestId)]};
}
function mappedInput(namespace=CANONICAL_READER_SOURCE):ReaderMigrationInput {
  const baseline=context(),source=context('11','7','9'),target=context('51','83','9001');
  const map:MigrationReaderMap={source_id:namespace,legacy_item_id:namespace===LOCAL_READER_SOURCE?'9':'9001',local_item_id:'9',article_id:article,topic_slug:'ai',digest_date:'2026-10-28'};
  return {source:{...source,maps:[map],articleIds:[article]},target,baseline:{verification:{verified:true,sourceId:CANONICAL_READER_SOURCE,sha256:readerContextFingerprint(baseline)},context:baseline}};
}
function withBase(input:ReaderMigrationInput,context:MigrationReaderContext){input.baseline={verification:{verified:true,sourceId:CANONICAL_READER_SOURCE,sha256:readerContextFingerprint(context)},context};return input;}
function field(plan:ReaderMigrationPlan,name:string,slug='ai'){return plan.topics.find(row=>row.slug===slug)!.fields.find(row=>row.field===name)!;}
function resolve(input:ReaderMigrationInput,plan:ReaderMigrationPlan,kind:ReaderResolution['kind'],code?:string):ReaderMigrationInput {
  const resolutions:Record<string,ReaderResolution>={...input.resolutions};
  for(const issue of plan.issues.filter(issue=>(!code||issue.code===code)&&issue.allowedResolutions.includes(kind)))resolutions[issue.id]=kind==='set-topic-value'?{kind,value:'5',reason:'Reviewed exact evidence.'}:{kind,reason:'Reviewed exact evidence.'};
  return {...input,resolutions};
}
function error(code:string){return (actual:unknown)=>{assert.ok(actual instanceof ReaderMigrationPlanningError);assert.equal(actual.code,code);assert.equal((actual as Error&{cause?:unknown}).cause,undefined);assert.doesNotMatch(String(actual)+JSON.stringify(actual),/SECRET_FIXTURE/);return true;};}
function deepFreeze<T>(value:T):T {if(value&&typeof value==='object'){Object.freeze(value);for(const child of Object.values(value))deepFreeze(child);}return value;}

test('canonical legacy coordinate remains authoritative while topic/digest/local numeric IDs differ',()=>{
  const input=mappedInput(),plan=planPrivateReaderMigration(input);
  assert.equal(plan.canApply,true);assert.equal(plan.mappings[0].articleId,article);assert.equal(plan.mappings[0].sourceLocalItemId,'9');assert.equal(plan.mappings[0].targetLocalItemId,'9001');
  assert.equal(plan.mappings[0].projection.readerHref,'/daily?topic=ai&date=2026-10-28#item-9001');
  assert.equal(plan.mappings[0].projection.canonicalLegacyHref,CANONICAL_READER_SOURCE+'/daily?topic=ai&date=2026-10-28#item-9001');
  assert.equal(plan.publicEditionsPolicy,'preserve-target');assert.deepEqual(plan.issues,[]);
});

for(const changed of ['url','topic','date'] as const)test('formal same-number different '+changed+' cannot be hijacked to another semantic ID',()=>{
  const input=mappedInput();const exact=item('204','83');const wrong=item('9001','83');
  if(changed==='url')wrong.fields={...wrong.fields,source_url:'https://example.test/articles/unrelated'};
  if(changed==='topic'){
    input.target={topics:[...input.target.topics,topic('52','other')],digests:[...input.target.digests,digest('84','52')],items:[]};wrong.digest_id='84';
  }
  if(changed==='date'){
    input.target={...input.target,digests:[...input.target.digests,digest('84','51','2026-10-29')]};wrong.digest_id='84';
  }
  input.target={...input.target,items:[wrong,exact]};const plan=planPrivateReaderMigration(input);
  assert.equal(plan.canApply,false);assert.equal(plan.mappings[0].targetLocalItemId,null);
  const issue=plan.issues.find(issue=>issue.code==='canonical_identity_mismatch')!;assert.deepEqual(issue.allowedResolutions,[]);
  const attempted=planPrivateReaderMigration({...input,resolutions:{[issue.id]:{kind:'accept-editorial-change',reason:'Cannot override identity.'}}});
  assert.equal(attempted.canApply,false);assert.equal(attempted.issues.find(row=>row.id===issue.id)!.resolutionError,'not_allowed');
});

test('source mapping topic/date cannot silently disagree with its local row or baseline',()=>{
  const input=mappedInput();input.source.maps=[{...input.source.maps[0],digest_date:'2026-10-29'}];
  assert.ok(planPrivateReaderMigration(input).issues.some(row=>row.code==='source_map_context_mismatch'));
  input.source.maps=[{...input.source.maps[0],local_item_id:null}];
  assert.ok(planPrivateReaderMigration(input).issues.some(row=>row.code==='canonical_baseline_context_mismatch'));
});

test('explicit editorial approval is bound to exact observed contents and cannot override changed URL',()=>{
  const input=mappedInput();input.target.items=[item('9001','83',{title:'修订标题',summary:'修订正文'})];
  const initial=planPrivateReaderMigration(input);assert.equal(initial.canApply,false);
  const approved=resolve(input,initial,'accept-editorial-change');assert.equal(planPrivateReaderMigration(approved).canApply,true);
  approved.target.items=[item('9001','83',{title:'修订标题',summary:'再次修订正文'})];
  const stale=planPrivateReaderMigration(approved);assert.equal(stale.canApply,false);assert.ok(stale.issues.some(row=>row.code==='stale_resolution'));assert.ok(stale.issues.some(row=>row.code==='canonical_editorial_change'&&row.status==='blocked'));
  approved.target.items=[item('9001','83',{source_url:'https://example.test/other'})];
  assert.ok(planPrivateReaderMigration(approved).issues.some(row=>row.code==='canonical_identity_mismatch'&&row.allowedResolutions.length===0));
});

test('canonical empty/generic URLs need complete equal content fingerprints and have no editorial escape',()=>{
  for(const url of ['', 'https://example.test/', 'https://x.com/author', 'https://github.com/org/repo']){
    const input=mappedInput();const baseline=context();baseline.items=[item('9001','10',{source_url:url})];withBase(input,baseline);
    input.source.items=[item('9','7',{source_url:url})];input.target.items=[item('9001','83',{source_url:url})];
    assert.equal(planPrivateReaderMigration(input).canApply,true);
    input.target.items=[item('9001','83',{source_url:url,summary:'不同正文，不能借旧编号替换'})];
    const blocked=planPrivateReaderMigration(input);assert.equal(blocked.canApply,false);assert.ok(blocked.issues.some(issue=>issue.code==='canonical_weak_identity'&&!issue.allowedResolutions.length));
  }
});

test('baseline capability must bind actual DTO payload hash; file claims are not provenance',()=>{
  const input=mappedInput();input.baseline!.context.items=[item('9001','10',{summary:'SECRET_FIXTURE tampered'})];
  assert.throws(()=>planPrivateReaderMigration(input),error('baseline_hash_mismatch'));
  const unverified=mappedInput();(unverified.baseline!.verification as {verified:boolean}).verified=false;
  assert.throws(()=>planPrivateReaderMigration(unverified),error('baseline_proof_invalid'));
  const missing=mappedInput();delete missing.baseline;const plan=planPrivateReaderMigration(missing);assert.equal(plan.canApply,false);assert.ok(plan.issues.some(row=>row.code==='canonical_baseline_missing'));
  const extra=mappedInput();(extra.baseline as unknown as Record<string,unknown>).filename='reader-business-baseline.json';assert.throws(()=>planPrivateReaderMigration(extra),error('invalid_input'));
});

test('local-database coordinate maps strict exact semantics to new ID and never claims a canonical legacy URL',()=>{
  const input=mappedInput(LOCAL_READER_SOURCE);delete input.baseline;
  input.target.items=[item('9','83',{source_url:'https://example.test/unrelated'}),item('204','83')];
  const plan=planPrivateReaderMigration(input);assert.equal(plan.canApply,true);assert.equal(plan.mappings[0].targetLocalItemId,'204');assert.equal(plan.mappings[0].projection.canonicalLegacyHref,null);assert.match(plan.mappings[0].projection.readerHref!,/#item-204$/);
});

test('local semantic equality normalizes microsecond timestamp offsets without millisecond loss',()=>{
  const input=mappedInput(LOCAL_READER_SOURCE);input.target.items=[item('204','83',{published_at:'2026-10-28 16:43:41.123456+08'})];
  assert.equal(planPrivateReaderMigration(input).mappings[0].targetLocalItemId,'204');
  input.target.items=[item('204','83',{published_at:'2026-10-28T08:43:41.123457Z'})];
  const different=planPrivateReaderMigration(input);assert.equal(different.canApply,false);assert.ok(different.issues.some(row=>row.code==='local_target_missing'));
});

test('duplicate exact local candidates block even when a URL exists; no-URL title alone is never sufficient',()=>{
  for(const url of ['https://example.test/article','']){
    const input=mappedInput(LOCAL_READER_SOURCE);input.source.items=[item('9','7',{source_url:url})];input.target.items=[item('204','83',{source_url:url}),item('205','83',{source_url:url})];
    const plan=planPrivateReaderMigration(input);assert.equal(plan.canApply,false);assert.ok(plan.issues.some(row=>row.code==='local_target_ambiguous'&&!row.allowedResolutions.length));
  }
  const noContent=mappedInput(LOCAL_READER_SOURCE);const empty={source_url:'',summary:'',original_excerpt:'',why_matters:''};noContent.source.items=[item('9','7',empty)];noContent.target.items=[item('204','83',empty)];
  assert.ok(planPrivateReaderMigration(noContent).issues.some(row=>row.code==='local_identity_incomplete'));
});

for(const cause of ['deleted-item','archived-topic','unpublished-digest'] as const)test('canonical '+cause+' requires named unavailable policy and projects no active pointer',()=>{
  const input=mappedInput();if(cause==='deleted-item')input.target.items=[];
  if(cause==='archived-topic')input.target.topics=[topic('51','ai',{deleted_at:at})];
  if(cause==='unpublished-digest')input.target.digests=[digest('83','51','2026-10-28',{status:'draft'})];
  const plan=planPrivateReaderMigration(input);assert.equal(plan.canApply,false);
  const approved=planPrivateReaderMigration(resolve(input,plan,'preserve-private-unavailable'));
  assert.equal(approved.canApply,true);assert.equal(approved.mappings[0].outcome,'unavailable');assert.equal(approved.mappings[0].targetLocalItemId,null);assert.equal(approved.mappings[0].projection.readerHref,null);assert.match(approved.mappings[0].projection.canonicalLegacyHref!,/#item-9001$/);assert.equal(approved.archivePolicy.privateRecordsHistoryIdempotency,'preserve-verbatim');
});

test('local missing/null source and absent target have explicit unavailable decisions rather than guessed identity',()=>{
  for(const cause of ['null-source','missing-target']){
    const input=mappedInput(LOCAL_READER_SOURCE);if(cause==='null-source')input.source.maps=[{...input.source.maps[0],local_item_id:null}];else input.target.items=[];
    const initial=planPrivateReaderMigration(input);assert.equal(initial.canApply,false);const plan=planPrivateReaderMigration(resolve(input,initial,'preserve-private-unavailable'));assert.equal(plan.canApply,true);assert.equal(plan.mappings[0].outcome,'unavailable');
  }
});

test('topic merge retains independent source and target edits, source new slug/config, and target new slug',()=>{
  const input=mappedInput();input.source.topics=[topic('11','ai',{description:'source description',enabled:'false',query_hints:'new keywords',collection_interval_days:'7'}),topic('12','new-slug',{deleted_at:at,collection_interval_days:'30'})];
  input.target.topics=[topic('51','ai',{name:'target name',sort_order:'-19',created_at:'2026-10-29T00:00:00Z'}),topic('52','target-slug')];
  const plan=planPrivateReaderMigration(input);assert.equal(plan.canApply,true);
  assert.deepEqual(field(plan,'description').desired,{known:true,value:'source description'});assert.equal(field(plan,'name').decision,'target-only');assert.deepEqual(field(plan,'sort_order').desired,{known:true,value:'-19'});assert.equal(field(plan,'created_at').decision,'retain-target-created-at');
  assert.deepEqual(field(plan,'enabled').desired,{known:true,value:'false'});assert.deepEqual(field(plan,'query_hints').desired,{known:true,value:'new keywords'});assert.deepEqual(field(plan,'collection_interval_days').desired,{known:true,value:'7'});
  assert.equal(plan.topics.find(row=>row.slug==='new-slug')!.action,'create-proposed');assert.deepEqual(field(plan,'deleted_at','new-slug').desired,{known:true,value:at});assert.equal(plan.topics.find(row=>row.slug==='target-slug')!.action,'retain-target');
});

test('three-way field conflicts carry reviewed values; illegal and stale resolutions fail closed',()=>{
  const input=mappedInput();input.source.topics=[topic('11','ai',{description:'source',collection_interval_days:'7'})];input.target.topics=[topic('51','ai',{description:'target',collection_interval_days:'5'})];
  const initial=planPrivateReaderMigration(input);assert.equal(initial.canApply,false);assert.equal(initial.issues.filter(row=>row.code==='topic_field_conflict').length,2);
  const chosen=resolve(input,initial,'use-source');const plan=planPrivateReaderMigration(chosen);assert.equal(plan.canApply,true);assert.deepEqual(field(plan,'description').desired,{known:true,value:'source'});
  const issue=initial.issues.find(row=>row.subject.type==='topic'&&row.subject.field==='collection_interval_days')!;
  const bad=planPrivateReaderMigration({...chosen,resolutions:{...chosen.resolutions,[issue.id]:{kind:'set-topic-value',value:'0',reason:'invalid frequency'}}});assert.equal(bad.canApply,false);assert.equal(bad.issues.find(row=>row.id===issue.id)!.resolutionError,'invalid_value');
  chosen.target.topics=[topic('51','ai',{description:'changed target',collection_interval_days:'5'})];assert.ok(planPrivateReaderMigration(chosen).issues.some(row=>row.code==='stale_resolution'));
});

test('baseline absent interval remains unknown, never fabricated as one; explicit null differs from field absence',()=>{
  const input=mappedInput();const baseline=clone(input.baseline!.context);const fields={...baseline.topics[0].fields};delete fields.collection_interval_days;baseline.topics[0].fields=fields;withBase(input,baseline);
  input.source.topics=[topic('11','ai',{collection_interval_days:'7'})];input.target.topics=[topic('51','ai',{collection_interval_days:'5'})];
  const plan=planPrivateReaderMigration(input);assert.deepEqual(field(plan,'collection_interval_days').baseline,{known:false});assert.ok(plan.issues.some(row=>row.code==='topic_base_field_unknown'));
  const chosen=planPrivateReaderMigration(resolve(input,plan,'set-topic-value'));assert.equal(chosen.canApply,true);assert.deepEqual(field(chosen,'collection_interval_days').desired,{known:true,value:'5'});
  const absent=clone(baseline);const absentFields={...absent.topics[0].fields};delete absentFields.deleted_at;absent.topics[0].fields=absentFields;
  assert.notEqual(readerContextFingerprint(absent),readerContextFingerprint(baseline));
});

test('target removed baseline topic is a deliberate recreate proposal rather than silent resurrection',()=>{
  const input=mappedInput();input.source.maps=[];input.target={topics:[],digests:[],items:[]};const initial=planPrivateReaderMigration(input);
  assert.equal(initial.canApply,false);assert.ok(initial.issues.some(row=>row.code==='target_topic_missing'));
  const plan=planPrivateReaderMigration(resolve(input,initial,'use-source'));assert.equal(plan.canApply,true);assert.equal(plan.topics[0].action,'create-proposed');
});

test('sync is explicitly rebuilt from target with no inherited watermarks/leases and source stats are separate archives',()=>{
  const input=mappedInput();input.source.digests=[...input.source.digests,digest('8','11','2026-10-27')];input.target.digests=[...input.target.digests,digest('100','51','2026-10-29')];
  const plan=planPrivateReaderMigration(input);assert.equal(plan.syncRebuild.bootstrap_cursor,'0');assert.equal(plan.syncRebuild.bootstrap_complete,false);assert.equal(plan.syncRebuild.lease_token,null);assert.equal(plan.syncRebuild.lease_until,null);assert.equal(plan.syncRebuild.sourceDigestCursors,'do-not-restore');
  assert.deepEqual(plan.syncRebuild.queue,[{digest_id:'83',version:'1',processed_version:'0',item_cursor:'0'},{digest_id:'100',version:'1',processed_version:'0',item_cursor:'0'}]);assert.deepEqual(plan.archivePolicy.sourceOnlyDigestIds,['8']);assert.equal(plan.archivePolicy.page_views,'retain-source-archive-do-not-merge');assert.equal(plan.archivePolicy.page_dwells,'retain-source-archive-do-not-merge');assert.equal(plan.archivePolicy.generation_runs,'retain-source-archive-do-not-merge');
});

test('private article UUIDs never merge when canonical and local mappings converge on one target row',()=>{
  const input=mappedInput();input.source.maps=[...input.source.maps,{...input.source.maps[0],source_id:LOCAL_READER_SOURCE,legacy_item_id:'9',article_id:'other-private-uuid'}];input.source.articleIds=[article,'other-private-uuid'];
  const plan=planPrivateReaderMigration(input);assert.equal(plan.canApply,false);assert.equal(plan.mappings.length,2);assert.ok(plan.mappings.every(row=>row.outcome==='blocked'&&row.targetLocalItemId===null&&row.projection.readerHref===null));assert.equal(plan.issues.filter(row=>row.code==='target_mapping_article_conflict').length,2);assert.deepEqual(plan.mappings.map(row=>row.articleId).sort(),[article,'other-private-uuid'].sort());
});

test('ID validation is decimal-string only while signed SQL sort_order remains legal',()=>{
  const input=mappedInput();input.source.items=[item('2147483647','7',{sort_order:'-2147483648'})];input.source.maps=[{...input.source.maps[0],local_item_id:'2147483647'}];
  assert.equal(planPrivateReaderMigration(input).canApply,true);
  for(const invalid of ['0','01','2147483648','9007199254740993','-1','1.0',9]){
    const bad=mappedInput();(bad.source.maps[0] as unknown as Record<string,unknown>).local_item_id=invalid;assert.throws(()=>planPrivateReaderMigration(bad),error('invalid_input'));
  }
  const bad=mappedInput();bad.source.topics=[topic('11','ai',{sort_order:'-2147483649'})];assert.throws(()=>planPrivateReaderMigration(bad),error('invalid_input'));
});

test('unknown source, target, baseline and field properties reject instead of being silently discarded',()=>{
  const cases=[(input:ReaderMigrationInput)=>{(input.source as unknown as Record<string,unknown>).old_cursor='SECRET_FIXTURE';},(input:ReaderMigrationInput)=>{(input.target.items[0].fields as Record<string,unknown>).new_column='SECRET_FIXTURE';},(input:ReaderMigrationInput)=>{(input.baseline!.context.topics[0] as unknown as Record<string,unknown>).extra='SECRET_FIXTURE';}];
  for(const change of cases){const input=mappedInput();change(input);assert.throws(()=>planPrivateReaderMigration(input),error('invalid_input'));}
  const undefinedValue=mappedInput();(undefinedValue.source.topics[0].fields as Record<string,unknown>).deleted_at=undefined;assert.throws(()=>planPrivateReaderMigration(undefinedValue),error('invalid_input'));
});

test('unknown namespace, missing private UUID membership and dangling local IDs do not guess',()=>{
  const unknown=mappedInput('https://unknown.example');assert.ok(planPrivateReaderMigration(unknown).issues.some(row=>row.code==='unsupported_reader_namespace'));
  const missing=mappedInput();missing.source.articleIds=[];assert.throws(()=>planPrivateReaderMigration(missing),error('invalid_input'));
  const dangling=mappedInput();dangling.source.maps=[{...dangling.source.maps[0],local_item_id:'14'}];assert.ok(planPrivateReaderMigration(dangling).issues.some(row=>row.code==='source_local_item_missing'));
});

test('source same-number replacement cannot escape canonical baseline checks through an exact target',()=>{
  const input=mappedInput();input.source.items=[item('9','7',{source_url:'https://example.test/articles/replacement'})];
  const plan=planPrivateReaderMigration(input);assert.equal(plan.canApply,false);assert.equal(plan.mappings[0].targetLocalItemId,null);assert.ok(plan.issues.some(row=>row.code==='canonical_identity_mismatch'));
});

test('disabled collection alone does not erase an available historical Reader link',()=>{
  const input=mappedInput();input.target.topics=[topic('51','ai',{enabled:'false'})];
  const plan=planPrivateReaderMigration(input);assert.equal(plan.canApply,true);assert.equal(plan.mappings[0].projection.status,'available');assert.deepEqual(field(plan,'enabled').desired,{known:true,value:'false'});
});

test('source-only archival needs explicit availability approval and separates current from planned links',()=>{
  const input=mappedInput();input.source.topics=[topic('11','ai',{deleted_at:at})];const before=clone(input);
  const pending=planPrivateReaderMigration(input);assert.equal(pending.canApply,false);assert.equal(pending.mappings[0].observedProjection.status,'available');assert.equal(pending.mappings[0].projection.status,'blocked');assert.equal(pending.mappings[0].projection.readerHref,null);assert.equal(pending.mappings[0].targetLocalItemId,null);assert.ok(pending.issues.some(row=>row.code==='topic_public_availability_change'&&row.allowedResolutions.includes('confirm-topic-availability')));
  const plan=planPrivateReaderMigration(resolve(input,pending,'confirm-topic-availability'));assert.equal(plan.canApply,true);assert.equal(plan.mappings[0].observedProjection.status,'available');assert.equal(plan.mappings[0].projection.status,'unavailable');assert.equal(plan.mappings[0].projection.readerHref,null);assert.equal(plan.mappings[0].targetLocalItemId,null);assert.equal(plan.mappings[0].projection.reasonCode,'confirmed_planned_topic_not_public');assert.deepEqual(input,before);assert.equal(plan.publicEditionsPolicy,'preserve-target');
});

test('source-only restoration needs explicit approval before a currently archived target has a final link',()=>{
  const input=mappedInput();const baseline=context();baseline.topics=[topic('1','ai',{deleted_at:at})];withBase(input,baseline);input.target.topics=[topic('51','ai',{deleted_at:at})];
  const pending=planPrivateReaderMigration(input);assert.equal(pending.canApply,false);assert.equal(pending.mappings[0].observedProjection.status,'unavailable');assert.equal(pending.mappings[0].projection.status,'blocked');assert.equal(pending.mappings[0].projection.readerHref,null);
  const plan=planPrivateReaderMigration(resolve(input,pending,'confirm-topic-availability'));assert.equal(plan.canApply,true);assert.equal(plan.mappings[0].observedProjection.status,'unavailable');assert.equal(plan.mappings[0].projection.status,'available');assert.equal(plan.mappings[0].targetLocalItemId,'9001');assert.match(plan.mappings[0].projection.readerHref!,/#item-9001$/);assert.deepEqual(field(plan,'deleted_at').desired,{known:true,value:null});
});

test('an unrelated unresolved issue also prevents consumers from using a final direct mapping',()=>{
  const input=mappedInput();input.source.topics=[topic('11','ai',{description:'source'})];input.target.topics=[topic('51','ai',{description:'target'})];
  const plan=planPrivateReaderMigration(input);assert.equal(plan.canApply,false);assert.equal(plan.mappings[0].observedProjection.status,'available');assert.equal(plan.mappings[0].projection.status,'blocked');assert.equal(plan.mappings[0].projection.readerHref,null);assert.equal(plan.mappings[0].targetLocalItemId,null);assert.equal(plan.mappings[0].outcome,'blocked');
});

test('source-only new slugs explicitly need allocation and never reuse source numeric topic IDs',()=>{
  const input=mappedInput();input.source.topics=[...input.source.topics,topic('12','new-slug')];const plan=planPrivateReaderMigration(input),newTopic=plan.topics.find(row=>row.slug==='new-slug')!;
  assert.equal(plan.canApply,true);assert.equal(newTopic.needsAllocation,true);assert.equal(newTopic.targetId,null);assert.equal(newTopic.sourceId,'12');assert.equal(newTopic.action,'create-proposed');assert.equal(plan.topics.find(row=>row.slug==='ai')!.needsAllocation,false);
});

test('non-JSON objects/accessors, hidden properties and over-limit contexts fail with fixed safe errors',()=>{
  const getter=mappedInput();Object.defineProperty(getter.target.topics[0].fields,'name',{enumerable:true,get(){throw new Error('SECRET_FIXTURE getter');}});assert.throws(()=>planPrivateReaderMigration(getter),error('invalid_input'));
  const hidden=mappedInput();Object.defineProperty(hidden.resolutions={},'SECRET_FIXTURE',{value:{kind:'use-source',reason:'hidden'},enumerable:false});assert.throws(()=>planPrivateReaderMigration(hidden),error('invalid_input'));
  const proto=mappedInput();Object.setPrototypeOf(proto.target,{SECRET_FIXTURE:true});assert.throws(()=>planPrivateReaderMigration(proto),error('invalid_input'));
  const many=mappedInput();many.target={...many.target,items:new Array(1_000_001)};assert.throws(()=>planPrivateReaderMigration(many),error('limit_exceeded'));
  for(const key of ['baseline','resolutions'])for(const value of [null,undefined]){const input=mappedInput();(input as unknown as Record<string,unknown>)[key]=value;assert.throws(()=>planPrivateReaderMigration(input),error('invalid_input'));}
});

test('plans and proofs are deterministic under input ordering and never mutate frozen source objects',()=>{
  const input=mappedInput();input.source.topics=[...input.source.topics,topic('12','other')];input.target.topics=[...input.target.topics,topic('52','other')];input.target.digests=[...input.target.digests,digest('84','52')];input.target.items=[...input.target.items,item('204','84')];
  const copy=clone(input);const plan=planPrivateReaderMigration(deepFreeze(input));assert.deepEqual(input,copy);
  const reordered=clone(copy);reordered.source.topics=[...reordered.source.topics].reverse();reordered.target.topics=[...reordered.target.topics].reverse();reordered.target.digests=[...reordered.target.digests].reverse();reordered.target.items=[...reordered.target.items].reverse();
  assert.deepEqual(planPrivateReaderMigration(reordered),plan);assert.match(plan.planSha256,/^[a-f0-9]{64}$/);
  const bodyChanged=clone(copy);bodyChanged.target.items=[item('9001','83',{engagement:'{"views":900719925474099312346}'}),item('204','84')];assert.notEqual(planPrivateReaderMigration(bodyChanged).targetContextSha256,plan.targetContextSha256);
});

test('malformed resolutions cannot inject arbitrary fields, values or error text',()=>{
  const input=mappedInput();input.source.topics=[topic('11','ai',{name:'source'})];input.target.topics=[topic('51','ai',{name:'target'})];const initial=planPrivateReaderMigration(input),issue=initial.issues.find(row=>row.code==='topic_field_conflict')!;
  const malformed={kind:'set-topic-value',value:'new',reason:'SECRET_FIXTURE',sql:'SECRET_FIXTURE'};
  assert.throws(()=>planPrivateReaderMigration({...input,resolutions:{[issue.id]:malformed as unknown as ReaderResolution}}),error('invalid_input'));
  assert.throws(()=>planPrivateReaderMigration({...input,resolutions:{['SECRET_FIXTURE']:{kind:'use-source',reason:'reviewed'}}}),error('invalid_resolution'));
});

test('unknown baseline maps only identical canonical identity and keeps all differing topic fields blocked',()=>{
  const input=mappedInput();const empty={topics:[],digests:[],items:[]};input.baseline={verification:{verified:true,sourceId:CANONICAL_READER_SOURCE,sha256:readerContextFingerprint(empty),mode:'unknown',sourceFingerprint:'1'.repeat(64),stableTargetFingerprint:'2'.repeat(64),targetDataSha256:'3'.repeat(64),resolutions:{}},context:empty};
  assert.equal(planPrivateReaderMigration(input).canApply,true);
  input.target.items=[item('9001','83',{summary:'changed'})];assert.ok(planPrivateReaderMigration(input).issues.some(row=>row.code==='canonical_unknown_baseline_unmatched'));
  input.source.items=[item('9','7',{source_url:''})];input.target.items=[item('9001','83',{source_url:''})];assert.equal(planPrivateReaderMigration(input).canApply,true);
  input.target.items=[item('9001','83',{source_url:'https://example.test/'})];assert.ok(planPrivateReaderMigration(input).issues.some(row=>row.code==='canonical_unknown_baseline_unmatched'));
  input.source.items=[item('9','7',{source_url:'',summary:'',why_matters:'',original_excerpt:''})];input.target.items=[item('9001','83',{source_url:'',summary:'',why_matters:'',original_excerpt:''})];assert.ok(planPrivateReaderMigration(input).issues.some(row=>row.code==='canonical_unknown_baseline_unmatched'));input.source.items=[item('9','7')];
  input.target.items=[item('9001','83')];input.target.topics=[topic('51','ai',{created_at:'2026-10-27T08:43:41.123456Z'})];const plan=planPrivateReaderMigration(input);const issue=plan.issues.find(row=>row.code==='topic_base_field_unknown'&&row.subject.type==='topic'&&row.subject.field==='created_at');assert.ok(issue);assert.deepEqual(issue.allowedResolutions,['keep-target']);
  input.baseline.verification.resolutions={[issue.id]:{kind:'keep-target',reason:'Reviewed.'}};assert.equal(planPrivateReaderMigration(input).canApply,true);
  assert.equal(planPrivateReaderMigration({...input,resolutions:input.baseline.verification.resolutions}).canApply,true);
  assert.throws(()=>planPrivateReaderMigration({...input,resolutions:{}}),error('invalid_resolution'));
  input.target.topics=[topic('51','ai',{created_at:'2026-10-26T08:43:41.123456Z'})];assert.equal(planPrivateReaderMigration(input).canApply,false);
});
