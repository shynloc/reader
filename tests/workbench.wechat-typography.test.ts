import {listenFetchFixture} from './helpers/fetch-fixture';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {wechatHTML,formatPlatform,htmlDocument,safeMarkdown} from '../src/lib/platform-format';
import {normalizeWechatTypography,resolveWechatTypography,wechatFontPresets,wechatTypographyDefaults,WechatTypographyError,type WechatTypography} from '../src/lib/wechat-typography';
import {createRecord,deleteRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {normalizeWechatPreset} from '../src/lib/workbench/wechat-preset';
import {preparePublication,executePublicationTask} from '../src/lib/workbench/publishing';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-typography-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test'});
const owner:Actor={id:'wechat-typography-owner',name:'Typography fixture',type:'owner',scopes:['*']};
const typography:WechatTypography={fontPreset:'serif',size:18,lineHeight:1.75,paragraphGap:24,letterSpacing:0.8};
const goldenBody='# 标题\n\n正文 **强调** 与 [来源](https://example.test/a)\n\n> 引用\n\n- 项目一\n- 项目二\n\n![原图](/api/workbench/assets/asset-fixture)\n\n```js\nconst x=1\n```\n\n|列|值|\n|-|-|\n|甲|乙|';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const canonical=(value:unknown):string=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as Record<string,unknown>)[key])).join(',')+'}':JSON.stringify(value);

test('absent typography preserves pre-change exact HTML across all three existing themes',()=>{
  const original={editorial:'df5e6dec53aa6df856ec04af1f145646b8e653cad44169cbe8e3b777b60313d3',klein:'9e74d0e6c3e6203ce56e577727545ce253cb5fca65acafb0ecda48cfe99d4c1c',ember:'70d90d793d056ee12fcfc0d8ba8f7d28bf9fbd37a047938cb5902c6840357319'};
  for(const [theme,expected]of Object.entries(original))for(const empty of [undefined,null,{}])assert.equal(hash(wechatHTML(goldenBody,theme,empty)),expected);
});
test('one shared finite whitelist accepts safe parameters and rejects styles, units, unknown fields and invalid numbers',()=>{
  assert.deepEqual(normalizeWechatTypography(typography),typography);assert.deepEqual(resolveWechatTypography({size:20}),{...wechatTypographyDefaults,size:20});assert.equal(normalizeWechatTypography({}),undefined);
  assert.deepEqual(normalizeWechatTypography({fontPreset:'system',size:14,lineHeight:1.3,paragraphGap:0,letterSpacing:0}),{fontPreset:'system',size:14,lineHeight:1.3,paragraphGap:0,letterSpacing:0});
  assert.deepEqual(normalizeWechatTypography({size:22,lineHeight:2.4,paragraphGap:40,letterSpacing:3}),{size:22,lineHeight:2.4,paragraphGap:40,letterSpacing:3});
  const invalid:unknown[]=['font-size:18px',[],1,{fontPreset:'serif;position:fixed'},{fontFamily:'Arial'},{css:'color:red'},{size:'18px'},{size:18.1},{size:13},{size:23},{lineHeight:NaN},{lineHeight:Infinity},{lineHeight:1.111},{lineHeight:2.41},{paragraphGap:-1},{paragraphGap:20.2},{letterSpacing:3.01},{letterSpacing:-0.1},{letterSpacing:undefined},JSON.parse('{"__proto__":{"polluted":true}}')];
  for(const value of invalid)assert.throws(()=>normalizeWechatTypography(value),WechatTypographyError);
});
test('fonts and body spacing render from controlled metadata without changing Markdown or trusting source styles',()=>{
  const body='## 标题\n\n<p style="font-size:999px;position:fixed" onclick="bad()">正文</p>\n\n> 引用\n\n- 列表\n\n```js\nconst x=1\n```',original=body;
  for(const font of wechatFontPresets){const html=wechatHTML(body,'klein',{...typography,fontPreset:font.id});assert.ok(html.includes('font-family:'+font.css+';'));assert.match(html,/margin:0 0 24px;font-size:18px;line-height:1.75;letter-spacing:0.8px/);assert.match(html,/<li style="margin:8px 0;font-size:18px;line-height:1.75;letter-spacing:0.8px/);assert.match(html,/font-family:Menlo,Consolas,monospace;font-size:13px/);assert.doesNotMatch(html,/999px|position:fixed|onclick|bad\(\)/);}
  const first=formatPlatform({title:'标题',body,platform:'wechat',theme:'klein',typography}),second=formatPlatform({title:'标题',body,platform:'wechat',theme:'ember',typography});assert.match(first.html,/#002FA7/);assert.match(second.html,/#E84921/);assert.equal(first.plain,body);assert.equal(second.plain,body);assert.equal(body,original);assert.ok(htmlDocument('标题',first.html).includes(first.html));
});
test('preflight reports unsafe typography as an error and other platform renderers remain independent',()=>{
  const invalid={fontPreset:'serif" onload="bad()'},result=formatPlatform({title:'标题',body:'正文',platform:'wechat',typography:invalid});assert.equal(result.html,'');assert.ok(result.issues.some(issue=>issue.severity==='error'&&issue.code==='invalid_wechat_typography'));assert.throws(()=>wechatHTML('正文','editorial',invalid),WechatTypographyError);assert.equal(formatPlatform({title:'标题',body:'正文',platform:'wordpress',typography:invalid}).html,safeMarkdown('正文'));
});

test('publication freezes the same typography used by preview and sends only that snapshot to local fixture drafts',async(t)=>{
  const calls:Array<{name:string;arguments:Record<string,any>}>=[];let connections=0;
  const server=createServer(async(request,response)=>{
    const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));response.setHeader('content-type','application/json');if(request.method!=='POST'){response.statusCode=405;response.end('{}');return;}const body=JSON.parse(Buffer.concat(chunks).toString()),reply=(result:unknown)=>response.end(JSON.stringify({jsonrpc:'2.0',id:body.id,result}));
    if(body.method==='initialize'){connections++;reply({protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local-typography-fixture',version:'1'}});return;}
    if(body.method.startsWith('notifications/')){response.statusCode=202;response.end();return;}
    if(body.method==='tools/list'){reply({tools:[{name:'create_draft',inputSchema:{type:'object',properties:{title:{type:'string'},content:{type:'string'},thumb_media_id:{type:'string'},digest:{type:'string'},author:{type:'string'}},required:['title','content','thumb_media_id']}},{name:'publish_draft',inputSchema:{type:'object',properties:{media_id:{type:'string'},confirmed:{type:'boolean'}},required:['media_id','confirmed']}}]});return;}
    if(body.method==='tools/call'){calls.push(body.params);reply({content:[{type:'text',text:JSON.stringify(body.params.name==='create_draft'?{media_id:'typography-draft-'+calls.length}:{publish_id:'typography-publish-'+calls.length})}]});return;}reply({});
  });await listenFetchFixture(server);const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
  try{
    const connector=await createRecord('connectors',{name:'Local typography fixture',transport:'mcp',baseUrl:base,timeoutMs:2000},owner),account=await createRecord('accounts',{name:'Local typography fixture',platform:'wechat',connectorId:connector.id,handle:'fixture'},owner),project=await createRecord('projects',{title:'Typography fixture'},owner);
    const variant=async(extra:Record<string,unknown>={})=>createRecord('variants',{projectId:project.id,platform:'wechat',title:'Typography fixture',body:'## Heading\n\nOriginal body.\n\n- Original list',theme:'klein',cover:'fixture-native-cover',...extra},owner);
    const prepare=(item:Awaited<ReturnType<typeof variant>>,extra:Record<string,unknown>={})=>preparePublication(owner,{variantId:item.id,revision:item.revision,accountId:account.id,action:'draft',...extra});
    await t.test('legacy frozen shape omits typography and its hash remains the old full contract',async()=>{
      for(const absent of [{},{typography:null},{typography:{}}]){const item=await variant(absent),result=await prepare(item),snapshot=result.item.data.snapshot as Record<string,unknown>;assert.equal(Object.hasOwn(snapshot,'typography'),false);assert.equal(result.item.data.snapshotHash,hash(canonical(snapshot)));assert.equal(calls.at(-1)?.arguments.content,wechatHTML(String(item.data.body),'klein'));}
    });
    await t.test('custom draft matches preview exactly and retained native drafts cannot publish changed spacing',async()=>{
      const item=await variant({typography}),expected=formatPlatform({title:String(item.data.title),body:String(item.data.body),platform:'wechat',theme:'klein',cover:'fixture-native-cover',typography}),result=await prepare(item);assert.equal(result.item.data.status,'draft');assert.deepEqual((result.item.data.snapshot as any).typography,typography);assert.equal(calls.at(-1)?.arguments.content,expected.html);assert.equal(result.item.data.formattedSnapshotHash,hash(canonical({html:expected.html,posts:null,platform:'wechat'})));
      const before=structuredClone(result.item.data.snapshot),changed=await updateRecord('variants',item.id,{typography:{...typography,paragraphGap:30}},item.revision,owner),count=calls.length;await assert.rejects(()=>prepare(changed,{action:'publish',fromDraftTaskId:result.item.id}),(error:any)=>error.code==='draft_content_changed');assert.equal(calls.length,count);assert.deepEqual((await getRecord('tasks',result.item.id,owner)).data.snapshot,before);assert.equal(changed.data.body,item.data.body);
    });
    await t.test('independent saved presets copy values into a draft and cannot mutate its frozen publication',async()=>{
      const preset=await createRecord('formatPresets',{name:'简洁蓝',platform:'wechat',theme:'klein',typography},owner);
      assert.deepEqual((await getRecord('formatPresets',preset.id,{...owner})).data,preset.data);
      await assert.rejects(()=>getRecord('formatPresets',preset.id,{id:'no-preset-scope',name:'Agent',type:'agent',scopes:['variants:read']}),(error:any)=>error.status===403);
      const applied=normalizeWechatPreset(preset.data),body='## 不变的正文\n\n这是预设测试。';
      const item=await variant({body,theme:applied.theme,typography:applied.typography});
      const expected=formatPlatform({title:String(item.data.title),body,platform:'wechat',theme:applied.theme,typography:applied.typography});
      const result=await prepare(item);assert.equal(calls.at(-1)?.arguments.content,expected.html);assert.equal((result.item.data.snapshot as any).body,body);assert.equal((result.item.data.snapshot as any).theme,'klein');assert.deepEqual((result.item.data.snapshot as any).typography,typography);
      const changed=await updateRecord('formatPresets',preset.id,{name:'橙色',theme:'ember',typography:{size:22}},preset.revision,owner);
      await assert.rejects(()=>updateRecord('formatPresets',preset.id,{theme:'editorial'},preset.revision,owner),(error:any)=>error.status===409);
      await deleteRecord('formatPresets',changed.id,changed.revision,owner);
      assert.deepEqual((await getRecord('tasks',result.item.id,owner)).data.snapshot,result.item.data.snapshot);
      const retained=await getRecord('variants',item.id,owner);assert.equal(retained.data.body,body);assert.equal(retained.data.theme,'klein');assert.deepEqual(retained.data.typography,typography);
      const newer=normalizeWechatPreset(changed.data);assert.equal(newer.theme,'ember');assert.deepEqual(newer.typography,{size:22});assert.equal(applied.theme,'klein');
    });
    await t.test('preset validation rejects arbitrary CSS and invalid theme before storage',async()=>{
      for(const input of [{name:'',platform:'wechat',theme:'klein'},{name:'a',platform:'wechat',theme:'invalid'},{name:'a',platform:'wechat',theme:['klein']},{name:'a',platform:'wechat',theme:'klein',typography:{size:'18px;color:red'}},{name:'a',platform:'wechat',theme:'klein',css:'position:fixed'}])await assert.rejects(()=>createRecord('formatPresets',input,owner),(error:any)=>error.status===400&&error.code==='invalid_format_preset');
    });
    await t.test('a repeated preset create key returns the original record rather than creating a duplicate',async()=>{
      const data={name:'Idempotent fixture',platform:'wechat',theme:'klein',typography:{size:18}},key='fixture-preset-create-unique-key';
      const first=await createRecord('formatPresets',data,owner,{idempotencyKey:key});const repeated=await createRecord('formatPresets',data,owner,{idempotencyKey:key});
      assert.equal(repeated.id,first.id);assert.equal(repeated.revision,first.revision);
      await assert.rejects(()=>createRecord('formatPresets',{...data,name:'different'},owner,{idempotencyKey:key}),(error:any)=>error.status===409&&error.code==='idempotency_conflict');
    });
    await t.test('scheduled execution uses its frozen typography after the current platform draft changes',async()=>{
      const item=await variant({typography}),due=Date.now()+60000,result=await prepare(item,{action:'schedule',scheduledAt:new Date(due).toISOString()}),expected=wechatHTML(String(item.data.body),'klein',typography);await updateRecord('variants',item.id,{typography:{fontPreset:'sans',size:22,lineHeight:2.4,paragraphGap:40,letterSpacing:3}},item.revision,owner);const originalNow=Date.now;Date.now=()=>due+1000;
      try{const executed=await executePublicationTask(result.item.id,owner);assert.equal(executed.item.data.status,'submitted');}finally{Date.now=originalNow;}
      assert.equal(calls.at(-2)?.name,'create_draft');assert.equal(calls.at(-2)?.arguments.content,expected);assert.deepEqual((await getRecord('tasks',result.item.id,owner)).data.snapshot,result.item.data.snapshot);
    });
    await t.test('invalid layout fails before connector discovery or a remote draft write',async()=>{
      const item=await variant({typography:{size:'18px;color:red'}}),beforeCalls=calls.length,beforeConnections=connections;await assert.rejects(()=>prepare(item),(error:any)=>error.status===400&&error.code==='invalid_wechat_typography');assert.equal(calls.length,beforeCalls);assert.equal(connections,beforeConnections);
    });
  }finally{await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
