import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {resolveMetricImportAccount,metricImportPlatform,type MetricImportAccount} from '../src/lib/workbench/metric-import-account';
import {decodeMetricImportBytes,parseMetricFile} from '../src/lib/workbench/metric-import';

const accounts:MetricImportAccount[]=[
  {id:'fixture-x-account',data:{name:'ShyNloc',handle:'@shynloc',platform:'x'}},
  {id:'fixture-wechat-account',data:{name:'ShyNloc',handle:'shynloc',platform:'wechat'}},
  {id:'fixture-blog-account',data:{name:'ShyNloc',handle:'editor',platform:'wordpress'}},
  {id:'fixture-second-x',data:{name:'Another X account',handle:'different',platform:'x_article'}},
];
const resolve=(row:Record<string,unknown>,fallback='')=>resolveMetricImportAccount(row,accounts,fallback);

test('metric import rejects duplicate-name/handle ambiguity rather than selecting the first account',()=>{
  for(const row of [{accountName:'ShyNloc'},{account:'ShyNloc'},{handle:'@shynloc'}]){const result=resolve(row,'fixture-x-account');assert.match(result.error||'',/匹配多项/);assert.equal(result.account,undefined);}
});
test('explicit accountId has priority but all additional row identities and platform must agree',()=>{
  assert.equal(resolve({accountId:'fixture-x-account',accountName:'ShyNloc',handle:'SHYNLOC',platform:'twitter'},'fixture-wechat-account').account?.id,'fixture-x-account');
  for(const row of [{accountId:'missing',accountName:'ShyNloc',platform:'x'},{accountId:'fixture-x-account',accountName:'Another X account'},{accountId:'fixture-x-account',handle:'@different'},{accountId:'fixture-x-account',account:'fixture-wechat-account'},{accountId:'fixture-x-account',platform:'wechat'},{accountId:123,accountName:'ShyNloc'}]){const result=resolve(row,'fixture-x-account');assert.ok(result.error);assert.equal(result.account,undefined);}
});
test('handle @/case normalization and explicit x/twitter family disambiguate the actual account',()=>{
  for(const platform of ['x','Twitter','x_post','x_thread','x_article'])for(const row of [{accountName:'shynloc',platform},{handle:' @SHYNLOC ',platform},{account:'@ShyNloc',platform}])assert.equal(resolve(row).account?.id,'fixture-x-account');
  assert.equal(resolve({handle:'@different',platform:'twitter'}).account?.id,'fixture-second-x');
});
test('wechat/blog use an explicit platform allowlist; lookalikes and object-prototype names are not aliases',()=>{
  for(const platform of ['wechat','weixin','微信公众号'])assert.equal(resolve({accountName:'ShyNloc',platform}).account?.id,'fixture-wechat-account');
  for(const platform of ['blog','wordpress','wp'])assert.equal(resolve({accountName:'ShyNloc',platform}).account?.id,'fixture-blog-account');
  for(const platform of ['xbox','my-twitter','wechat-compatible','my-blog','constructor','__proto__']){assert.equal(metricImportPlatform(platform),null);assert.ok(resolve({accountId:'fixture-x-account',platform}).error);}
});
test('default applies only to genuinely absent row identity and never masks conflicts or no-match rows',()=>{
  assert.equal(resolve({followers:9},'fixture-wechat-account').account?.id,'fixture-wechat-account');assert.equal(resolve({accountId:'',accountName:'',handle:'',platform:'wechat'},'fixture-wechat-account').account?.id,'fixture-wechat-account');
  for(const row of [{accountName:'No such name'},{handle:'@not-registered'},{accountId:'missing'},{accountName:'ShyNloc',handle:'@different'},{platform:'x'}]){const result=resolve(row,'fixture-wechat-account');assert.ok(result.error);assert.equal(result.account,undefined);}
  assert.match(resolve({}).error||'',/提供|默认/);assert.match(resolve({},'missing-default').error||'',/默认账号不存在/);
});
test('actual CSV preview resolves platform-qualified rows and reports ambiguity per row, keeping metadata out of values',async()=>{
  const csv='accountName,platform,handle,asOf,followers\nShyNloc,twitter,@shynloc,2026-10-28,120\nShyNloc,,,2026-10-28,130\nShyNloc,wechat,shynloc,2026-10-28,45\nMissing,x,,2026-10-28,2';
  const rows=await parseMetricFile(csv,'fixture-metrics.csv',accounts,[],'fixture-blog-account');assert.equal(rows.length,4);assert.equal(rows[0].error,undefined);assert.equal(rows[0].data.accountId,'fixture-x-account');assert.deepEqual(rows[0].data.values,{followers:120});assert.match(rows[1].error||'',/匹配多项/);assert.equal(rows[2].error,undefined);assert.equal(rows[2].data.accountId,'fixture-wechat-account');assert.match(rows[3].error||'',/无法匹配/);assert.equal((rows[0].data.rawSource as Record<string,unknown>).platform,'twitter');
});
test('actual JSON preview preserves IDs and deterministic duplicates across platform aliases and refuses ID conflicts',async()=>{
  const rows=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',platform:'x',asOf:'2026-10-28',source:'fixture',sourceRecordId:'observation-1',values:{followers:120}},{accountId:'fixture-x-account',platform:'twitter',asOf:'2026-10-28',source:'fixture',sourceRecordId:'observation-1',values:{followers:120}},{kind:'metrics',data:{accountId:'fixture-x-account',handle:'@different',asOf:'2026-10-28',values:{followers:120}}},{asOf:'2026-10-28',values:{followers:45}}]),'fixture-metrics.json',accounts,[],'fixture-wechat-account');
  assert.equal(rows[0].data.accountId,'fixture-x-account');assert.equal(rows[0].duplicate,false);assert.equal(rows[1].duplicate,false);assert.equal(rows[1].legacyReview,true);assert.equal(rows[0].fingerprint,rows[1].fingerprint);assert.match(rows[2].error||'',/冲突/);assert.equal(rows[3].data.accountId,'fixture-wechat-account');assert.equal(rows[3].error,undefined);
  const again=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',platform:'Twitter',asOf:'2026-10-28',source:'fixture',sourceRecordId:'observation-1',values:{followers:120}}]),'fixture-metrics.json',accounts,[{data:rows[0].data}]);assert.equal(again[0].duplicate,false);assert.equal(again[0].legacyReview,true);
});

test('CSV and unquoted JSON numbers retain unsafe original digits without collapsing distinct values',async()=>{
  const csv='accountId,asOf,followers\nfixture-x-account,2026-10-28,9007199254740992\nfixture-x-account,2026-10-28,9007199254740993\nfixture-x-account,2026-10-28,0.1234567890123456789';
  const rows=await parseMetricFile(csv,'fixture.csv',accounts,[]);assert.deepEqual(rows.map(row=>(row.data.values as Record<string,unknown>).followers),['9007199254740992','9007199254740993','0.1234567890123456789']);assert.equal(new Set(rows.map(row=>row.fingerprint)).size,3);assert.ok(rows.every(row=>!row.error&&!row.duplicate&&row.numberWarnings?.length));
  const raw='[{"accountId":"fixture-x-account","asOf":"2026-10-28","values":{"followers":9007199254740993}},{"accountId":"fixture-x-account","asOf":"2026-10-28","values":{"followers":"9007199254740993"}}]';
  const json=await parseMetricFile(raw,'fixture.json',accounts,[]);assert.equal((json[0].data.values as Record<string,unknown>).followers,'9007199254740993');assert.deepEqual(json[0].data.sourceNumberTokens,[{path:['values','followers'],token:'9007199254740993'}]);assert.equal(json[1].data.sourceNumberTokens,undefined);assert.notEqual(json[0].fingerprint,json[1].fingerprint);assert.equal(json[1].duplicate,false);
});
test('semantic fingerprints distinguish content identity, observation time, level, unit, scope, precision and window',async()=>{
  const common={accountId:'fixture-x-account',asOf:'2026-10-28',source:'fixture',values:{views:100},metricLevels:{views:'content'},metricUnits:{views:'views'},metricScopes:{views:'total'},metricPrecision:{views:'exact'},contentUrl:'https://example.test/one',observedAt:'2026-10-28T09:00:00Z',periodFrom:'2026-10-01',periodTo:'2026-10-28'};
  const variants=[common,{...common,contentUrl:'https://example.test/two'},{...common,metricLevels:{views:'account'}},{...common,metricUnits:{views:'impressions'}},{...common,metricScopes:{views:'other'}},{...common,metricPrecision:{views:'approximate'}},{...common,observedAt:'2026-10-28T10:00:00Z'},{...common,periodTo:'2026-10-27'},{...common,taskId:'task-other'}];
  const rows=await parseMetricFile(JSON.stringify(variants),'fixture.json',accounts,[]);assert.ok(rows.every(row=>!row.error&&!row.duplicate));assert.equal(new Set(rows.map(row=>row.fingerprint)).size,variants.length);
  const again=await parseMetricFile(JSON.stringify([common]),'fixture.json',accounts,[{data:rows[0].data}]);assert.equal(again[0].duplicate,false);assert.equal(again[0].legacyReview,true);
});
test('flat CSV and JSON keep recognized association and scope metadata out of metric values',async()=>{
  const csv='accountId,asOf,contentUrl,taskId,timezone,views\nfixture-x-account,2026-10-28,https://example.test/post,task-1,Asia/Shanghai,120';
  const [row]=await parseMetricFile(csv,'fixture.csv',accounts,[]);assert.deepEqual(row.data.values,{views:120});assert.equal(row.data.contentUrl,'https://example.test/post');assert.equal(row.data.taskId,'task-1');assert.equal(row.data.timezone,'Asia/Shanghai');
  const [json]=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',asOf:'2026-10-28',views:120,contentUrl:'https://example.test/post',metricLevels:{views:'content'},metricUnits:{views:'views'},timezone:'Asia/Shanghai'}]),'fixture.json',accounts,[]);assert.deepEqual(json.data.values,{views:120});assert.deepEqual(json.data.metricLevels,{views:'content'});assert.deepEqual(json.data.metricUnits,{views:'views'});
});
test('CSV approximation and per-metric metadata are parsed explicitly, with malformed maps rejected',async()=>{
  const csv='accountId,asOf,followers,approximate,metricLevels\nfixture-x-account,2026-10-28,100,true,"{""followers"":""account""}"\nfixture-x-account,2026-10-28,101,false,not-json';
  const [first,invalid]=await parseMetricFile(csv,'fixture.csv',accounts,[]);assert.equal(first.data.approximate,true);assert.deepEqual(first.data.metricLevels,{followers:'account'});assert.deepEqual(first.data.values,{followers:100});assert.match(invalid.error||'',/metricLevels/);
  const [bad]=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:1},metricPrecision:{followers:'maybe'}}]),'fixture.json',accounts,[]);assert.match(bad.error||'',/metricPrecision/);
});
test('invalid rows cannot poison deduplication of a later valid row',async()=>{
  const rows=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',platform:'wechat',asOf:'2026-10-28',values:{followers:100}},{accountId:'fixture-x-account',platform:'x',asOf:'2026-10-28',values:{followers:100}}]),'fixture.json',accounts,[]);
  assert.ok(rows[0].error);assert.equal(rows[1].error,undefined);assert.equal(rows[1].duplicate,false);
});
test('legacy fingerprint collisions require review and request keys bind complete payloads',async()=>{
  const stable=(value:unknown)=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v);
  const legacy=createHash('sha256').update(stable({accountId:'fixture-x-account',asOf:'2026-10-28',period:'',scope:'',source:'fixture.json',values:{views:100}})).digest('hex');
  const old={id:'old-record',revision:2,data:{accountId:'fixture-x-account',asOf:'2026-10-28',values:{views:999},contentUrl:'https://example.test/old',rawSource:{values:{views:100}},importFingerprint:legacy}};
  const input={accountId:'fixture-x-account',asOf:'2026-10-28',values:{views:100},contentUrl:'https://example.test/new'};
  const [row]=await parseMetricFile(JSON.stringify([input]),'fixture.json',accounts,[old]);assert.equal(row.duplicate,false);assert.equal(row.legacyReview,true);assert.equal(row.legacyCandidates?.[0].revision,2);assert.equal(old.data.values.views,999);
  const [same]=await parseMetricFile(JSON.stringify([input]),'fixture.json',accounts,[old]);assert.equal(row.requestKey,same.requestKey);
  const [different]=await parseMetricFile(JSON.stringify([{...input,accountName:'ShyNloc'}]),'fixture.json',accounts,[old]);assert.equal(row.fingerprint,different.fingerprint);assert.notEqual(row.requestKey,different.requestKey);
});
test('legacy JSON scientific-number fingerprints are found without importing their lossy values',async()=>{
  const stable=(value:unknown)=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v);
  const legacy=createHash('sha256').update(stable({accountId:'fixture-x-account',asOf:'2026-10-28',period:'',scope:'',source:'fixture.json',values:{followers:1e50}})).digest('hex');
  const input='[{"accountId":"fixture-x-account","asOf":"2026-10-28","values":{"followers":1e50}}]';
  const [row]=await parseMetricFile(input,'fixture.json',accounts,[{id:'old',data:{accountId:'fixture-x-account',importFingerprint:legacy,values:{followers:1e50}}}]);
  assert.equal(row.legacyReview,true);assert.equal(row.duplicate,false);assert.equal((row.data.values as Record<string,unknown>).followers,'1e50');assert.deepEqual(row.data.sourceNumberTokens,[{path:['values','followers'],token:'1e50'}]);
});
test('workbench record reimport skips identical IDs and asks before recreating a changed record',async()=>{
  const [first]=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:100}}]),'fixture.json',accounts,[]);
  const saved={id:'fixture-metric',kind:'metrics',revision:1,data:first.data},input=JSON.stringify([saved]);
  const [same]=await parseMetricFile(input,'backup.json',accounts,[saved]);assert.equal(same.duplicate,true);assert.equal(same.sameRecord,true);
  const changed={...saved,revision:2,data:{...saved.data,values:{followers:101}}};
  const [review]=await parseMetricFile(input,'backup.json',accounts,[changed]);assert.equal(review.duplicate,false);assert.equal(review.legacyReview,true);assert.equal(review.legacyCandidates?.[0].revision,2);assert.equal(changed.data.values.followers,101);
});
test('equal fields without observation identity require review and carry distinct per-preview request keys',async()=>{
  const item={accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:100}};
  const [first,second]=await parseMetricFile(JSON.stringify([item,item]),'fixture.json',accounts,[]);assert.equal(first.duplicate,false);assert.equal(second.duplicate,false);assert.equal(second.legacyReview,true);assert.match(second.reviewReason||'',/不能仅凭/);assert.notEqual(first.requestKey,second.requestKey);
  const [later]=await parseMetricFile(JSON.stringify([item]),'fixture.json',accounts,[{id:'saved',data:first.data}]);assert.equal(later.duplicate,false);assert.equal(later.legacyReview,true);
  const [sameFile]=await parseMetricFile(JSON.stringify([item,item]),'fixture.json',accounts,[{id:'saved',data:first.data}]);assert.equal(sameFile.duplicate,true);assert.equal(sameFile.requestKey,first.requestKey);
});
test('unknown top-level evidence and explicit null are not silently merged',async()=>{
  const common={accountId:'fixture-x-account',asOf:'2026-10-28',source:'fixture',values:{views:100}},rows=await parseMetricFile(JSON.stringify([{...common,postId:'post-a'},{...common,postId:'post-b'},{...common,externalEvidence:'A'},{...common,externalEvidence:'B'}]),'fixture.json',accounts,[]);assert.equal(new Set(rows.map(row=>row.fingerprint)).size,4);assert.ok(rows.every(row=>!row.duplicate));
  const flat=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',asOf:'2026-10-28',id:'post-1',views:100},{accountId:'fixture-x-account',asOf:'2026-10-28',id:'post-2',views:100}]),'fixture.json',accounts,[]);assert.notEqual(flat[0].fingerprint,flat[1].fingerprint);
  const missing=await parseMetricFile(JSON.stringify([{...common,values:{likes:1,views:null}},{...common,values:{likes:1}}]),'fixture.json',accounts,[]);assert.equal((missing[0].data.values as Record<string,unknown>).views,null);assert.notEqual(missing[0].fingerprint,missing[1].fingerprint);
});
test('missing legacy fingerprints, conflicting dates and unknown flat columns require explicit attention',async()=>{
  const input={accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:100}},old={id:'old',data:{accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:100}}};
  const [candidate]=await parseMetricFile(JSON.stringify([input]),'fixture.json',accounts,[old]);assert.equal(candidate.legacyReview,true);assert.equal(candidate.duplicate,false);
  const [undated]=await parseMetricFile(JSON.stringify([input]),'fixture.json',accounts,[{id:'undated',data:{accountId:'fixture-x-account',values:{followers:100}}}]);assert.equal(undated.legacyReview,true);
  const [textCandidate]=await parseMetricFile(JSON.stringify([input]),'fixture.json',accounts,[{id:'text-old',revision:1,data:{accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:'100'}}}]);assert.equal(textCandidate.legacyReview,true);assert.deepEqual(textCandidate.reviewReferences,[{id:'text-old',revision:1}]);
  const [partial]=await parseMetricFile(JSON.stringify([input]),'fixture.json',accounts,[{id:'partial',revision:1,data:{accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:100,likes:1}}}]);assert.equal(partial.legacyReview,true);
  const [differentDate]=await parseMetricFile(JSON.stringify([input]),'fixture.json',accounts,[{id:'different',data:{accountId:'fixture-x-account',asOf:'2026-10-27',values:{followers:100}}}]);assert.equal(differentDate.legacyReview,false);
  const [conflict]=await parseMetricFile(JSON.stringify([{...input,date:'2026-10-20'}]),'fixture.json',accounts,[]);assert.match(conflict.error||'',/日期字段相互冲突/);
  const [unknown]=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',asOf:'2026-10-28',currency:'CNY',views:100}]),'fixture.json',accounts,[]);assert.deepEqual(unknown.unknownFields,['currency']);
  const [source]=await parseMetricFile(JSON.stringify([{...input,source:{id:'one'}}]),'fixture.json',accounts,[]);assert.match(source.error||'',/source 必须为文本/);
});
test('file decoding rejects invalid UTF-8 instead of replacing source characters',()=>{
  assert.equal(decodeMetricImportBytes(new TextEncoder().encode('中文,100').buffer),'中文,100');assert.throws(()=>decodeMetricImportBytes(new Uint8Array([0xc4,0xe3]).buffer),/不是有效的 UTF-8/);
});
test('too many possible historical matches remain blocked and bounded for review',async()=>{
  const old=Array.from({length:150},(_,i)=>({id:'old-'+i,revision:1,data:{accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:100}}}));
  const [row]=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:100}}]),'fixture.json',accounts,old);
  assert.equal(row.legacyReview,true);assert.equal(row.reviewUnverifiable,true);assert.equal(row.legacyCandidates?.length,101);
});
test('exported numeric-token provenance remains reported evidence without impersonating fresh source tokens',async()=>{
  const raw='[{"accountId":"fixture-x-account","asOf":"2026-10-28","values":{"followers":9007199254740993}}]',[first]=await parseMetricFile(raw,'fixture.json',accounts,[]);
  const [restored]=await parseMetricFile(JSON.stringify([{id:'old',kind:'metrics',data:first.data}]),'backup.json',accounts,[]);assert.equal((restored.data.values as Record<string,unknown>).followers,'9007199254740993');assert.deepEqual(restored.data.sourceNumberTokens,[{path:['values','followers'],token:'9007199254740993'}]);assert.equal(restored.data.sourceNumberTokensBasis,'includes-reported-history');assert.match(restored.numberWarnings?.join(' ')||'',/未独立核验/);
  const changed={...first.data,values:{followers:'9007199254740994'}};const [corrected]=await parseMetricFile(JSON.stringify([{id:'old',kind:'metrics',data:changed}]),'backup.json',accounts,[]);assert.equal(corrected.data.sourceNumberTokens,undefined);assert.deepEqual(corrected.data.priorSourceNumberTokens,[{path:['values','followers'],token:'9007199254740993'}]);
  const [again]=await parseMetricFile(JSON.stringify([{id:'again',kind:'metrics',data:corrected.data}]),'backup2.json',accounts,[]);assert.deepEqual(again.data.priorSourceNumberTokens,[{path:['values','followers'],token:'9007199254740993'}]);assert.match(again.numberWarnings?.join(' ')||'',/未独立核验/);
  const [forged]=await parseMetricFile(JSON.stringify([{accountId:'fixture-x-account',asOf:'2026-10-28',values:{followers:'9007199254740993'},sourceNumberTokens:[{path:['values','followers'],token:'9007199254740993'}]}]),'fixture.json',accounts,[]);assert.match(forged.error||'',/无法与所附原始字段核对/);
});
test('legacy imported JSON numbers with unverifiable tokens do not become exact on migration',async()=>{
  const old={accountId:'fixture-x-account',asOf:'2026-10-28',origin:'metric-import',values:{views:0.12345678901234568,followers:100},metricPrecision:{views:'exact'},rawSource:{values:{views:0.12345678901234568,followers:'100'}}};
  const [row]=await parseMetricFile(JSON.stringify([{id:'old',kind:'metrics',data:old}]),'backup.json',accounts,[]);assert.equal((row.data.values as Record<string,unknown>).views,0.12345678901234568);assert.equal((row.data.metricPrecision as Record<string,unknown>).views,'unknown');assert.equal((row.data.metricPrecision as Record<string,unknown>).followers,undefined);assert.match(row.numberWarnings?.join(' ')||'',/原始数字 token 无法独立核验/);assert.equal(old.metricPrecision.views,'exact');
});
test('CSV retains source cell whitespace while normalizing fields and rejecting dangerous column names',async()=>{
  const csv='accountId,asOf,followers,note\nfixture-x-account,2026-10-28," 9007199254740993 ","  line one\nline two  "';const [row]=await parseMetricFile(csv,'fixture.csv',accounts,[]);
  assert.equal((row.data.rawSource as Record<string,unknown>).followers,' 9007199254740993 ');assert.equal((row.data.rawSource as Record<string,unknown>).note,'  line one\nline two  ');assert.equal((row.data.values as Record<string,unknown>).followers,' 9007199254740993 ');
  for(const key of ['__proto__','constructor','prototype']){await assert.rejects(()=>parseMetricFile(`accountId,asOf,${key}\nfixture-x-account,2026-10-28,1`,'fixture.csv',accounts,[]),/字段名无效/);const [bad]=await parseMetricFile(`[{"accountId":"fixture-x-account","asOf":"2026-10-28","values":{"${key}":1,"likes":1}}]`,'fixture.json',accounts,[]);assert.match(bad.error||'',/指标字段名无效/);assert.equal(({} as any).flag,undefined);}
  for(const value of ['"100"0','1"2"3'])await assert.rejects(()=>parseMetricFile(`accountId,asOf,followers\nfixture-x-account,2026-10-28,${value}`,'fixture.csv',accounts,[]),/CSV 引号/);
  const [quoted]=await parseMetricFile('accountId,asOf,followers\nfixture-x-account,2026-10-28,"100"','fixture.csv',accounts,[]);assert.equal((quoted.data.values as Record<string,unknown>).followers,100);
});
test('unsafe numeric tokens outside a metrics wrapper are rejected rather than losing provenance',async()=>{
  const input='[{"kind":"metrics","revision":9007199254740993,"data":{"accountId":"fixture-x-account","asOf":"2026-10-28","values":{"views":1}}}]';const [row]=await parseMetricFile(input,'fixture.json',accounts,[]);assert.match(row.error||'',/记录外层.*改为字符串/);
});


test('import preview keeps original numeric spellings separate from stored values and excludes untrusted proofs',async()=>{
  const csv='accountId,asOf,followers,likes,views,comments,shares\nfixture-x-account,2026-10-28," 1.00 ",1e2,9007199254740993,24.6K,-0';
  const [flat]=await parseMetricFile(csv,'fixture.csv',accounts,[]);assert.deepEqual(flat.numericInputs,{followers:' 1.00 ',likes:'1e2'});assert.deepEqual(flat.data.values,{followers:1,likes:100,views:'9007199254740993',comments:'24.6K',shares:'-0'});assert.equal(Object.hasOwn(flat.data,'numericInputs'),false);
  const raw=String.raw`{"records":{"metrics":[{"kind":"metrics","data":{"accountId":"fixture-x-account","asOf":"2026-10-28","values":{"views":1.00,"likes":1e+2,"followers":"1\u002e00","shares":9007199254740993,"comments":"24.6K"},"_metricInputProof":{"views":{"fake":true}}}}]}}`;
  const [json]=await parseMetricFile(raw,'backup.json',accounts,[]);assert.equal(json.error,undefined);assert.deepEqual(json.numericInputs,{views:'1.00',likes:'1e+2',followers:'1.00'});assert.equal((json.data.values as any).views,1);assert.equal((json.data.values as any).likes,100);assert.equal((json.data.values as any).shares,'9007199254740993');assert.equal(Object.hasOwn(json.data,'_metricInputProof'),false);assert.deepEqual((json.data.rawSource as any)._metricInputProof,{views:{fake:true}});assert.equal(Object.hasOwn(json.data,'numericInputs'),false);
  const [one]=await parseMetricFile(String.raw`{"accountId":"fixture-x-account","asOf":"2026-10-28","views":1.500,"_metricInputProof":12}`,'flat.json',accounts,[]);assert.deepEqual(one.numericInputs,{views:'1.500'});assert.deepEqual(one.data.values,{views:1.5});assert.equal(Object.hasOwn(one.data,'_metricInputProof'),false);assert.equal((one.data.rawSource as any)._metricInputProof,12);
  const [nested]=await parseMetricFile(String.raw`[{"accountId":"fixture-x-account","asOf":"2026-10-28","metrics":{"views":2.00,"object":{"inside":3.00},"unsafe":0.1234567890123456789,"text":"5e2"}}]`,'metrics.json',accounts,[]);assert.deepEqual(nested.numericInputs,{views:'2.00',text:'5e2'});assert.equal((nested.data.values as any).unsafe,'0.1234567890123456789');
});
