import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import http from 'node:http';
import dns from 'node:dns/promises';
import {syncBuiltinESMExports} from 'node:module';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {query} from '../src/lib/db';
import {createAgent,requireActor,setupOwner} from '../src/lib/workbench/auth';
import {createRecord,deleteRecord,getRecord,listRecords,updateRecord} from '../src/lib/workbench/records';
import {handleWorkbenchMcp} from '../src/lib/workbench/mcp';
import {syncReader,syncRSS} from '../src/lib/workbench/actions';
import {articleCollectionKey,articleLocatorURL,collectionOriginKey,ingestCollectedArticle,normalizedArticleURL,prepareArticleCollection,type CollectionOrigin} from '../src/lib/workbench/article-ingest';
import {articleHasSourceType,articleReadingTopics,articleSourceIds,articleSourceLabels} from '../src/lib/workbench/article-sources-shared';
import {projectArticleSources} from '../src/lib/workbench/article-provenance';
import {importReaderBundle,legacyReaderArticleId,migrateReadingState,readerArticleId,type ReaderBundle} from '../src/lib/workbench/import-reader';
import {syncReaderDatabase} from '../src/lib/workbench/reader-sync';
import type {Actor,WBRecord} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-article-ingest-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');Object.assign(process.env,{NODE_ENV:'test',APP_URL:'http://127.0.0.1:4177'});
const appURL='http://127.0.0.1:4177',feedBase='http://rss.ingest.fixture.test';
type FeedItem={title:string;link?:string;guid?:string;date?:string;encoded?:string};
const escape=(value:string)=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]!));
const xml=(items:FeedItem[])=>'<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Ingest fixture feed</title>'+items.map(item=>'<item><title>'+escape(item.title)+'</title>'+(item.link?'<link>'+escape(item.link)+'</link>':'')+(item.guid?'<guid isPermaLink="false">'+escape(item.guid)+'</guid>':'')+(item.date?'<pubDate>'+item.date+'</pubDate>':'')+'<description>Unmodified source excerpt</description>'+(item.encoded?'<content:encoded>'+escape(item.encoded)+'</content:encoded>':'')+'</item>').join('')+'</channel></rss>';
const origin=(key:string):CollectionOrigin=>({type:'rss',sourceKey:'fixture-feed:'+key,sourceId:'fixture-source-'+key,itemKey:'fixture-item'});
const bundle=(key:string,url:string,id:number,date='2026-10-09'):ReaderBundle=>({schemaVersion:1,source:{id:'fixture-reader-'+key,scope:'database-business-export',complete:true,counts:{topics:1,digests:1,items:1}},topics:[{id:1,name:'Reader '+key,slug:'ingest-'+key}],digests:[{id:1,topic_id:1,digest_date:date,status:'ready',generated_at:date+'T07:45:00Z'}],items:[{id,digest_id:1,title:'Reader original '+key,source_url:url,summary:'Reader source summary'}]});
const articleForURL=async(url:string)=>(await query<{id:string;data:Record<string,any>;revision:number;deleted_at:string|null}>("SELECT id,data,revision,deleted_at FROM wb_records WHERE kind='articles' AND data->>'url'=$1",[url])).rows;

test('article URL identity is conservative, strips only standard tracking, and treats homepage links as weak locators',()=>{
 assert.equal(normalizedArticleURL(' HTTPS://Example.test:443/news?id=2&utm_source=one&utm_medium=rss&utm_campaign=c&utm_term=t&utm_content=c&utm_id=x#part '),'https://example.test/news?id=2');
 assert.equal(articleLocatorURL('https://example.test/?utm_source=rss'),null);assert.equal(articleLocatorURL('https://example.test/?id=2'),'https://example.test/?id=2');
 assert.notEqual(normalizedArticleURL('https://example.test/news?id=1'),normalizedArticleURL('https://example.test/news?id=2'));assert.notEqual(normalizedArticleURL('http://example.test/news'),normalizedArticleURL('https://example.test/news'));assert.notEqual(normalizedArticleURL('https://example.test/News'),normalizedArticleURL('https://example.test/news'));
 assert.equal(normalizedArticleURL('https://user:password@example.test/news'),null);assert.equal(normalizedArticleURL('file:///private/article'),null);
 assert.notEqual(readerArticleId({title:'Same headline',source_url:'https://example.test/'},'ai','2026-10-09'),readerArticleId({title:'Same headline',source_url:'https://example.test/'},'ai','2026-10-10'));
});

test('RSS, Reader imports and SQL ingestion share durable article identity without changing private content or read scopes',async(t)=>{
 execFileSync(process.execPath,['scripts/migrate.mjs'],{env:process.env,stdio:'pipe'});
 const setup=await setupOwner(new Request(appURL+'/api/workbench/auth/setup',{method:'POST',headers:{origin:appURL}}),{email:'ingest@example.test',name:'Ingest fixture owner',password:'Isolated ingest fixture!2026'}),owner=await requireActor(new Request(appURL+'/api/workbench/bootstrap',{headers:{cookie:setup.cookie.split(';')[0]}}));
 const feeds=new Map<string,FeedItem[]>(),requests:string[]=[],clients:Client[]=[];
 const server=http.createServer((request,response)=>{const path=new URL(request.url||'/',feedBase).pathname;requests.push(path);response.setHeader('content-type','application/rss+xml');response.end(xml(feeds.get(path)||[]));});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const port=(server.address() as {port:number}).port;
 const originalLookup=dns.lookup,originalRequest=http.request;
 dns.lookup=(async()=>[{address:'93.184.216.34',family:4}]) as unknown as typeof dns.lookup;
 http.request=((input:any,options:any,callback:any)=>{const target=new URL(String(input));assert.equal(target.hostname,'rss.ingest.fixture.test');target.hostname='127.0.0.1';target.port=String(port);return originalRequest(target,{...options,lookup:undefined},callback);}) as typeof http.request;syncBuiltinESMExports();
 const source=async(path:string,items:FeedItem[],name=path,extra:Record<string,unknown>={})=>{feeds.set(path,items);return createRecord('sources',{name,url:feedBase+path,enabled:true,readingTopic:'RSS '+name,...extra},owner);};
 const count=async()=>Number((await query<{count:string}>("SELECT COUNT(*)::text AS count FROM wb_records WHERE kind='articles'")).rows[0].count);
 try{
  await t.test('editing a feed topic affects later collection while old articles and origin labels remain unchanged',async()=>{
   const oldLink='https://news.fixture.test/topic-before',newLink='https://news.fixture.test/topic-after',defaultLink='https://news.fixture.test/topic-default';
   const feed=await source('/topic-edit',[{title:'Before topic change',guid:'before-topic',link:oldLink}],'Topic edit',{readingTopic:'Original topic',topic:'Legacy topic'});
   assert.equal((await syncRSS(owner,feed.id)).created,1);const [oldRow]=await articleForURL(oldLink),oldArticle=await getRecord('articles',oldRow.id,owner);
   assert.equal(oldArticle.data.readingTopic,'Original topic');assert.ok(articleReadingTopics(oldArticle).includes('Original topic'));
   let sourceRecord=await getRecord('sources',feed.id,owner);sourceRecord=await updateRecord('sources',feed.id,{readingTopic:'New topic',topic:'New topic'},sourceRecord.revision,owner);
   feeds.set('/topic-edit',[{title:'Before topic change',guid:'before-topic',link:oldLink},{title:'After topic change',guid:'after-topic',link:newLink}]);
   assert.equal((await syncRSS(owner,feed.id)).created,1);const [newRow]=await articleForURL(newLink),newArticle=await getRecord('articles',newRow.id,owner),oldAfter=await getRecord('articles',oldRow.id,owner);
   assert.equal(newArticle.data.readingTopic,'New topic');assert.ok(articleReadingTopics(newArticle).includes('New topic'));assert.deepEqual(oldAfter.data,oldArticle.data);assert.deepEqual(oldAfter.collectionOrigins,oldArticle.collectionOrigins);
   sourceRecord=await getRecord('sources',feed.id,owner);await updateRecord('sources',feed.id,{readingTopic:'',topic:''},sourceRecord.revision,owner);
   feeds.set('/topic-edit',[{title:'No topic',guid:'default-topic',link:defaultLink}]);assert.equal((await syncRSS(owner,feed.id)).created,1);const [defaultRow]=await articleForURL(defaultLink);assert.equal((await getRecord('articles',defaultRow.id,owner)).data.readingTopic,'我的订阅');
   const legacy=await createRecord('sources',{name:'Legacy topic feed',url:feedBase+'/legacy-topic',enabled:true,topic:'Legacy only'},owner);feeds.set('/legacy-topic',[{title:'Legacy item',guid:'legacy-topic',link:'https://news.fixture.test/legacy-topic'}]);assert.equal((await syncRSS(owner,legacy.id)).created,1);const [legacyRow]=await articleForURL('https://news.fixture.test/legacy-topic');assert.equal((await getRecord('articles',legacyRow.id,owner)).data.readingTopic,'Legacy only');
  });
  await t.test('RSS encoded body is collected as readable text while summary and existing Owner edits are preserved',async()=>{
   const link='https://news.fixture.test/full-body',feed=await source('/full-body',[{title:'Full article',guid:'full-body',link,encoded:'<p>First paragraph &amp; context</p><p>Second paragraph</p>'}]);
   assert.equal((await syncRSS(owner,feed.id)).created,1);const [row]=await articleForURL(link),article=await getRecord('articles',row.id,owner);
   assert.equal(article.data.summary,'Unmodified source excerpt');assert.match(String(article.data.content),/First paragraph & context/);assert.match(String(article.data.content),/Second paragraph/);assert.doesNotMatch(String(article.data.content),/<\/?p>/);
   const edited=await updateRecord('articles',article.id,{content:'Owner edited this article'},article.revision,owner);assert.equal((await syncRSS(owner,feed.id)).created,0);const current=await getRecord('articles',article.id,owner);assert.equal(current.data.content,'Owner edited this article');assert.equal(current.revision,edited.revision);
  });
  await t.test('same permalink in concurrent independent sources creates one article and preserves both source associations',async()=>{
   const link='https://news.fixture.test/shared?id=1',a=await source('/same-a',[{title:'First title',link:link+'&utm_source=a',guid:'a'}],'Feed A'),b=await source('/same-b',[{title:'Different title for the same article',link:link+'&utm_source=b#part',guid:'b'}],'Feed B');
   const before=await count(),results=await Promise.all([syncRSS(owner,a.id),syncRSS(owner,b.id)]);assert.equal(results.reduce((n,result)=>n+result.created,0),1);assert.equal(await count(),before+1);
   const keys=(await query<{article_id:string;source_id:string}>("SELECT article_id,source_id FROM wb_article_ingest_keys WHERE kind='origin' AND source_id=ANY($1::text[])",[[a.id,b.id]])).rows;assert.equal(keys.length,2);assert.equal(new Set(keys.map(row=>row.article_id)).size,1);
   const item=await getRecord('articles',keys[0].article_id,owner);assert.ok(String(item.data.url).includes('utm_source='),'Original URL is evidence, not silently rewritten.');assert.deepEqual(new Set(item.collectionOrigins?.map(row=>row.sourceId)),new Set([a.id,b.id]));assert.deepEqual(new Set(articleSourceIds(item)),new Set([a.id,b.id]));
  });
  await t.test('same page with business id/p queries remains distinct; homepages do not collapse different news or dates',async()=>{
   const a=await source('/query-a',[{title:'Same headline',guid:'one',link:'https://news.fixture.test/?id=1'},{title:'Same headline',guid:'two',link:'https://news.fixture.test/?id=2'},{title:'Same headline',guid:'three',link:'https://news.fixture.test/?p=1'}]);assert.equal((await syncRSS(owner,a.id)).created,3);
   const home=await source('/home',[{title:'First homepage news',guid:'reused',link:'https://home.fixture.test/?utm_source=a',date:'Thu, 09 Oct 2025 08:00:00 GMT'},{title:'Other homepage news',guid:'reused',link:'https://home.fixture.test/',date:'Thu, 09 Oct 2025 08:00:00 GMT'},{title:'First homepage news',guid:'reused',link:'https://home.fixture.test/',date:'Fri, 10 Oct 2025 08:00:00 GMT'}]);assert.equal((await syncRSS(owner,home.id)).created,3);assert.equal((await syncRSS(owner,home.id)).created,0);
  });
  await t.test('a later RSS source never overwrites an Owner article, read/star flags, original provenance or revision',async()=>{
   const link='https://news.fixture.test/owned',saved=await createRecord('articles',{title:'Owner controlled title',url:link,content:'PRIVATE_OWNER_BODY',source:'Original Reader publisher',sourceType:'reader',readingTopic:'AI',read:true,starred:true,later:true},owner),feed=await source('/owner',[{title:'Remote replacement',link:link+'#new',guid:'owner'}],'Owner feed');
   assert.equal((await syncRSS(owner,feed.id)).created,0);const current=await getRecord('articles',saved.id,owner);assert.deepEqual(current.data,saved.data);assert.equal(current.revision,1);assert.equal(articleHasSourceType(current,'reader'),true);assert.equal(articleHasSourceType(current,'rss'),true);assert.ok(articleReadingTopics(current).includes('RSS Owner feed'));assert.ok(articleSourceLabels(current,[]).includes('Owner feed'));assert.equal(current.collectionOrigins?.some(row=>row.sourceId===feed.id),true);
  });
  await t.test('archived articles are not recreated, and readding a feed without item links preserves GUID identity and new source membership',async()=>{
   const link='https://news.fixture.test/archived',feed=await source('/archived',[{title:'Archive fixture',link,guid:'archived'}]);assert.equal((await syncRSS(owner,feed.id)).created,1);const [article]=await articleForURL(link);await deleteRecord('articles',article.id,article.revision,owner);const before=await count();assert.equal((await syncRSS(owner,feed.id)).created,0);assert.equal(await count(),before);assert.ok((await articleForURL(link))[0].deleted_at);
   const first=await source('/no-link',[{title:'No-link stable item',guid:'no-link-guid'}],'Old no-link feed');assert.equal((await syncRSS(owner,first.id)).created,1);const known=(await listRecords('articles',owner)).find(row=>row.data.sourceId===first.id)!;await deleteRecord('sources',first.id,(await getRecord('sources',first.id,owner)).revision,owner);const second=await source('/no-link',[{title:'No-link stable item',guid:'no-link-guid'}],'New no-link feed');assert.equal((await syncRSS(owner,second.id)).created,0);const current=await getRecord('articles',known.id,owner);assert.ok(current.collectionOrigins?.some(row=>row.sourceId===second.id));assert.ok(current.collectionOrigins?.some(row=>row.sourceId===first.id));
  });
  await t.test('RSS-first then Reader bundle reuses the same ID, keeps Reader numeric/read-state mappings, and renders in both classes',async()=>{
   const link='https://news.fixture.test/rss-first',feed=await source('/rss-first',[{title:'RSS first source',link,guid:'rss-first'}]);assert.equal((await syncRSS(owner,feed.id)).created,1);const [existing]=await articleForURL(link),input=bundle('rss-first',link,301),before=await count();
   const preview=await importReaderBundle(owner,input,{dryRun:true});assert.equal(preview.created.articles,0);assert.equal(await count(),before);const applied=await importReaderBundle(owner,input);assert.equal(applied.created.articles,0);assert.equal(applied.mappings[0].articleId,existing.id);assert.equal((await importReaderBundle(owner,input)).created.articles,0);
   await migrateReadingState(owner,{sourceId:input.source!.id,readIds:[301],starIds:[301]});const current=await getRecord('articles',existing.id,owner);assert.equal(current.data.read,true);assert.equal(current.data.starred,true);assert.equal(articleHasSourceType(current,'reader'),true);assert.equal(articleHasSourceType(current,'rss'),true);assert.ok(articleReadingTopics(current).includes('Reader rss-first'));assert.equal(current.data.title,'RSS first source');
  });
  await t.test('Reader-first then RSS reuses ID without weakening Owner changes or original business date',async()=>{
   const link='https://news.fixture.test/reader-first',input=bundle('reader-first',link,401),report=await importReaderBundle(owner,input);assert.equal(report.created.articles,1);const original=await getRecord('articles',report.mappings[0].articleId,owner),edited=await updateRecord('articles',original.id,{content:'Owner revised Reader body',read:true,later:true},original.revision,owner),feed=await source('/reader-first',[{title:'RSS later title',link:link+'?utm_medium=rss',guid:'later'}],'Later RSS');
   assert.equal((await syncRSS(owner,feed.id)).created,0);const current=await getRecord('articles',original.id,owner);assert.deepEqual(current.data,edited.data);assert.equal(current.revision,edited.revision);assert.ok(articleReadingTopics(current).includes('Reader reader-first'));assert.ok(articleReadingTopics(current).includes('RSS Later RSS'));assert.equal(current.data.sourceDate,'2026-10-09');
  });
  await t.test('SQL Reader increment reuses an RSS article and its old item mapping stays atomic with provenance',async()=>{
   const link='https://news.fixture.test/sql-cross',feed=await source('/sql-cross',[{title:'RSS SQL cross fixture',link,guid:'sql-cross'}]);await syncRSS(owner,feed.id);const [existing]=await articleForURL(link);
   const topic=(await query<{id:number}>("INSERT INTO topics(name,slug) VALUES('SQL AI fixture','ingest-sql') RETURNING id")).rows[0],digest=(await query<{id:number}>("INSERT INTO digests(topic_id,digest_date,status) VALUES($1,'2026-10-12','ready') RETURNING id",[topic.id])).rows[0],item=(await query<{id:number}>("INSERT INTO digest_items(digest_id,title,source_url,summary) VALUES($1,'SQL later title',$2,'SQL source excerpt') RETURNING id",[digest.id,link])).rows[0];
   const result=await syncReaderDatabase(owner,{force:true,bootstrapBatchSize:200,digestBatchSize:20});assert.equal(result.errorCode,undefined);assert.equal(result.created,0);const map=(await query<{article_id:string}>('SELECT article_id FROM wb_reader_item_map WHERE local_item_id=$1',[item.id])).rows[0];assert.equal(map.article_id,existing.id);const current=await getRecord('articles',existing.id,owner);assert.equal(current.data.title,'RSS SQL cross fixture');assert.equal(articleHasSourceType(current,'reader'),true);assert.ok(articleReadingTopics(current).includes('SQL AI fixture'));
  });
  await t.test('the public Reader action uses the same URL identity rather than title-dependent copies',async()=>{
   const link='https://news.fixture.test/public-cross',feed=await source('/public-cross',[{title:'RSS public fixture',link,guid:'public-cross'}]);await syncRSS(owner,feed.id);const [existing]=await articleForURL(link),originalFetch=globalThis.fetch;
   globalThis.fetch=async(input:any)=>{const url=new URL(String(input));assert.equal(url.hostname,'reader.jintao.co.uk');const value=url.pathname==='/api/topics'?{topics:[{slug:'public-fixture',name:'Public Reader fixture'}]}:url.searchParams.has('dates')?{dates:['2026-10-13']}:{digest:{id:951},items:[{id:951,title:'Public later title',source_url:link+'?utm_campaign=reader',summary:'Public source'}]};return new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});};
   try{const result=await syncReader(owner,true);assert.equal(result.created,0);assert.equal(result.seen,1);}finally{globalThis.fetch=originalFetch;}assert.equal(articleHasSourceType(await getRecord('articles',existing.id,owner),'reader'),true);
  });
  await t.test('concurrent Reader bundle and RSS collection create only one article, both provenance paths survive',async()=>{
   const link='https://news.fixture.test/concurrent-cross',feed=await source('/concurrent-cross',[{title:'RSS concurrent source',link,guid:'concurrent-cross'}]),before=await count(),[rss,reader]=await Promise.all([syncRSS(owner,feed.id),importReaderBundle(owner,bundle('concurrent-cross',link,501))]);assert.equal(rss.created+reader.created.articles,1);assert.equal(await count(),before+1);const current=await getRecord('articles',reader.mappings[0].articleId,owner);assert.equal(articleHasSourceType(current,'rss'),true);assert.equal(articleHasSourceType(current,'reader'),true);
  });
  await t.test('old homepage Reader item mappings remain authoritative instead of being silently reassigned',async()=>{
   const input=bundle('legacy-home','https://legacy-home.fixture.test/',601),item=input.items[0],legacyId=legacyReaderArticleId(item,'ingest-legacy-home','2026-10-09');await createRecord('articles',{title:'Owner existing homepage citation',url:item.source_url,read:true},owner,{id:legacyId});
   await query('INSERT INTO wb_reader_item_map(source_id,legacy_item_id,article_id,local_item_id,topic_slug,digest_date) VALUES($1,$2,$3,NULL,$4,$5)',[input.source!.id,'601',legacyId,'ingest-legacy-home','2026-10-09']);const report=await importReaderBundle(owner,input);assert.equal(report.created.articles,0);assert.equal(report.mappings[0].articleId,legacyId);assert.equal((await getRecord('articles',legacyId,owner)).data.title,'Owner existing homepage citation');
  });
  await t.test('failed article writes roll back identity, occurrence, versions and audit as one transaction',async()=>{
   await prepareArticleCollection(owner);const rejected={title:'REJECT_INGEST_FIXTURE',url:'https://news.fixture.test/rejected'},entry=origin('rejected');await query("CREATE FUNCTION ingest_fixture_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.data->>'title'='REJECT_INGEST_FIXTURE' THEN RAISE EXCEPTION 'fixture-only'; END IF; RETURN NEW; END $$");await query('CREATE TRIGGER ingest_fixture_reject BEFORE INSERT ON wb_records FOR EACH ROW EXECUTE FUNCTION ingest_fixture_reject()');
   try{await assert.rejects(()=>ingestCollectedArticle(owner,rejected,entry,{prepared:true}));assert.equal((await query('SELECT key FROM wb_article_ingest_keys WHERE key=ANY($1::text[])',[[articleCollectionKey(rejected,entry),collectionOriginKey(entry)]])).rows.length,0);assert.equal((await articleForURL(rejected.url)).length,0);}finally{await query('DROP TRIGGER ingest_fixture_reject ON wb_records');await query('DROP FUNCTION ingest_fixture_reject()');}
  });
  await t.test('write-only MCP sync_source succeeds on nonempty feeds without reading articles or exposing feed configuration',async()=>{
   const feed=await source('/scope',[{title:'Scoped feed item',link:'https://news.fixture.test/scope',guid:'scope'}],'Scoped feed',{url:feedBase+'/scope?token=fixture-feed-secret'}),credential=await createAgent(owner,{name:'Write-only RSS fixture',scopes:['mcp:use','sources:read','sources:write','articles:write']}),actor:Actor={id:credential.id,name:credential.name,type:'agent',scopes:['mcp:use','sources:read','sources:write','articles:write']};
   const client=new Client({name:'Scoped RSS test client',version:'1.0'});clients.push(client);await client.connect(new StreamableHTTPClientTransport(new URL(appURL+'/api/mcp'),{requestInit:{headers:{authorization:'Bearer '+credential.token}},fetch:async(input,init)=>handleWorkbenchMcp(new Request(input,init))}));assert.ok((await client.listTools()).tools.some(tool=>tool.name==='sync_source'));
   const result=await client.callTool({name:'sync_source',arguments:{sourceId:feed.id}});assert.equal(result.isError,undefined);assert.equal((result.structuredContent as any).created,1);assert.equal((await client.callTool({name:'sync_source',arguments:{sourceId:feed.id}})).isError,undefined);assert.equal(JSON.stringify(result).includes('fixture-feed-secret'),false);assert.equal(JSON.stringify(result).includes('PRIVATE_OWNER_BODY'),false);
   const [saved]=await articleForURL('https://news.fixture.test/scope');await assert.rejects(()=>getRecord('articles',saved.id,actor),(error:any)=>error.code==='insufficient_scope');await assert.rejects(()=>projectArticleSources([{id:saved.id,kind:'articles',data:{}}],actor),(error:any)=>error.code==='insufficient_scope');assert.equal(actor.scopes.includes('articles:read'),false);
   const reader:Actor={id:'article-only-reader',name:'Article reader only',type:'agent',scopes:['articles:read']},projected=await getRecord('articles',saved.id,reader),listed=(await listRecords('articles',reader)).find(row=>row.id===saved.id)!;assert.ok(projected.collectionOrigins?.some(row=>row.sourceId===feed.id));assert.deepEqual(listed.collectionOrigins,projected.collectionOrigins);for(const leaked of ['fixture-feed-secret','sourceKey','sourceUrl','itemKey','legacyIdentity'])assert.equal(JSON.stringify(projected.collectionOrigins).includes(leaked),false,leaked);await assert.rejects(()=>getRecord('sources',feed.id,reader),(error:any)=>error.code==='insufficient_scope');
  });
 }finally{for(const client of clients)await client.close();dns.lookup=originalLookup;http.request=originalRequest;syncBuiltinESMExports();await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};if(state.readerEmbedded)await(await state.readerEmbedded).close();delete state.readerEmbedded;}
});
