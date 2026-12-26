import {listenFetchFixture} from './helpers/fetch-fixture';
import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import http from 'node:http';
import {searchWeb,MAX_SEARCH_RESPONSE_BYTES} from '../src/lib/workbench/search';
import {createRecord} from '../src/lib/workbench/records';
import {errorResponse,WorkbenchError} from '../src/lib/workbench/errors';
import type {Actor} from '../src/lib/workbench/types';

mkdirSync(join(process.cwd(),'var'),{recursive:true});process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-search-test-'));process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
const owner:Actor={id:'search-test-owner',name:'Search fixture owner',type:'owner',scopes:['*']};
const secret='not-a-real-search-secret/fixture-2026';
const requests:Array<{url:string;headers:http.IncomingHttpHeaders;body:any}>=[];
const listen=listenFetchFixture;
const close=(server:http.Server)=>new Promise<void>((resolve,reject)=>{server.closeAllConnections();server.close(error=>error?reject(error):resolve());});
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};const pending=state.readerEmbedded;if(pending)await(await pending).close();delete state.readerEmbedded;});

test('search services use chosen providers, bounded HTTP and sanitized normalized results',async(t)=>{
  let mode='ok',receiverHits=0;
  const receiver=http.createServer((req,res)=>{receiverHits++;res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({results:[]}));});const receiverPort=await listen(receiver);
  const server=http.createServer(async(req,res)=>{
    res.on('error',()=>{});const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const raw=Buffer.concat(chunks).toString('utf8');
    requests.push({url:req.url||'',headers:req.headers,body:raw?JSON.parse(raw):undefined});
    if(mode==='redirect'){res.writeHead(307,{Location:'http://127.0.0.1:'+receiverPort+'/must-not-receive'});res.end();return;}
    if(mode==='timeout'){res.writeHead(200,{'Content-Type':'application/json'});res.flushHeaders();return;}
    if(mode==='http-error'){res.writeHead(401,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'upstream echo '+secret}));return;}
    if(mode==='bad-json'){res.writeHead(200,{'Content-Type':'application/json'});res.end('not json '+secret);return;}
    if(mode==='not-json'){res.writeHead(200,{'Content-Type':'text/html'});res.end('<html>'+secret+'</html>');return;}
    if(mode==='oversize'){res.writeHead(200,{'Content-Type':'application/json'});res.write('{"results":[],"extra":"');res.end('x'.repeat(MAX_SEARCH_RESPONSE_BYTES+1)+'"}');return;}
    const results=mode==='empty'?[]:[
      {title:'<b>Search fixture</b>',url:'https://example.test/article#section',snippet:'Exact fixture summary',published_date:'2026-10-09'},
      {title:'Duplicate URL',url:'https://example.test/article#other',description:'skip duplicate'},
      {title:'Unsafe scheme',url:'javascript:alert(1)',snippet:'skip'},
      {title:'Unsafe userinfo',url:'https://user:password@example.test/private',snippet:'skip'},
      {title:'Credential URL',url:'https://example.test/leak?key='+encodeURIComponent(secret).replaceAll('%2F','%2f'),snippet:'skip'},
      {title:'Echo '+secret,url:'https://example.test/second',content:'Content echoes '+secret},
      {title:'Missing date',url:'http://example.test/third',description:'<em>Third summary</em>'}
    ];
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify((req.url||'').startsWith('/brave')?{web:{results}}:{results}));
  });const port=await listen(server);
  let customId='',tavilyId='',braveId='',searxId='';
  try{
    await t.test('unconfigured, unauthorized and malformed requests do not contact a service',async()=>{
      await assert.rejects(searchWeb(owner,{query:'fixture'}),(e:any)=>e.status===409);
      await assert.rejects(searchWeb({...owner,type:'agent',scopes:['articles:read']},{query:'fixture'}),(e:any)=>e.status===403);
      for(const query of ['',42,'x'.repeat(1001)])await assert.rejects(searchWeb(owner,{query}),(e:any)=>e.status===400);
      assert.equal(requests.length,0);
      customId=(await createRecord('search',{name:'Custom fixture',provider:'custom',baseUrl:'http://127.0.0.1:'+port+'/custom',apiKey:secret,enabled:true,default:true,timeoutMs:300},owner)).id;
      tavilyId=(await createRecord('search',{name:'Tavily fixture',provider:'tavily',baseUrl:'http://127.0.0.1:'+port+'/tavily',apiKey:secret,enabled:true},owner)).id;
      braveId=(await createRecord('search',{name:'Brave fixture',provider:'brave',baseUrl:'http://127.0.0.1:'+port+'/brave',apiKey:secret,enabled:true},owner)).id;
      searxId=(await createRecord('search',{name:'SearXNG fixture',provider:'searxng',baseUrl:'http://127.0.0.1:'+port+'/searxng',enabled:true},owner)).id;
    });
    await t.test('custom GET encodes only query and normalizes safe deduplicated results',async()=>{
      const result=await searchWeb(owner,{query:'AI & cars? 中文',serviceId:customId,context:'PRIVATE_CONTEXT_MUST_NOT_BE_SENT'} as any);
      const sent=requests.at(-1)!;assert.equal(sent.body,undefined);assert.equal(new URL(sent.url,'http://fixture').searchParams.get('q'),'AI & cars? 中文');assert.equal(sent.headers.authorization,'Bearer '+secret);assert.equal(sent.url.includes('PRIVATE_CONTEXT'),false);
      assert.equal(result.serviceId,customId);assert.equal(result.results.length,3);assert.equal(result.results[0].title,'Search fixture');assert.equal(result.results[0].summary,'Exact fixture summary');assert.equal(result.results[0].url,'https://example.test/article');assert.equal(result.results[0].publishedAt,'2026-10-09');assert.equal(result.results[2].publishedAt,undefined);assert.equal(result.results[2].summary,'Third summary');assert.equal(JSON.stringify(result).includes(secret),false);assert.match(result.results[1].summary,/隐藏凭据/);
    });
    await t.test('Tavily POST uses Bearer header and excludes project context',async()=>{
      await searchWeb(owner,{query:'Tavily fixture query',serviceId:tavilyId});const sent=requests.at(-1)!;assert.equal(sent.headers.authorization,'Bearer '+secret);assert.equal(sent.body.query,'Tavily fixture query');assert.equal(sent.body.max_results,10);assert.equal(sent.body.include_answer,false);assert.equal(JSON.stringify(sent.body).includes(secret),false);
    });
    await t.test('Brave GET uses subscription header and web.results',async()=>{
      const result=await searchWeb(owner,{query:'Brave fixture query',serviceId:braveId});const sent=requests.at(-1)!;assert.equal(sent.headers['x-subscription-token'],secret);assert.equal(sent.headers.authorization,undefined);assert.equal(new URL(sent.url,'http://fixture').searchParams.get('q'),'Brave fixture query');assert.equal(result.results.length,3);
    });
    await t.test('SearXNG requests JSON without requiring a paid-service key',async()=>{
      const result=await searchWeb(owner,{query:'SearX fixture query',serviceId:searxId});const sent=requests.at(-1)!;assert.equal(new URL(sent.url,'http://fixture').searchParams.get('format'),'json');assert.equal(sent.headers.authorization,undefined);assert.equal(result.serviceId,searxId);
    });
    await t.test('missing, disabled or unsupported explicit service never falls back',async()=>{
      const before=requests.length;await assert.rejects(searchWeb(owner,{query:'private fixture',serviceId:'missing-id'}),(e:any)=>e.status===404);await assert.rejects(searchWeb(owner,{query:'private fixture',serviceId:''}),(e:any)=>e.status===400);
      const disabled=await createRecord('search',{name:'Disabled fixture',provider:'custom',baseUrl:'http://127.0.0.1:'+port+'/disabled',enabled:false},owner);await assert.rejects(searchWeb(owner,{query:'private fixture',serviceId:disabled.id}),(e:any)=>e.status===409);
      const bad=await createRecord('search',{name:'Unsupported fixture',provider:'other',baseUrl:'http://127.0.0.1:'+port+'/other',enabled:true},owner);await assert.rejects(searchWeb(owner,{query:'private fixture',serviceId:bad.id}),(e:any)=>e.status===400);assert.equal(requests.length,before);
    });
    await t.test('only the configured default receives an unselected service request',async()=>{
      const result=await searchWeb(owner,{query:'default fixture'});assert.equal(result.serviceId,customId);assert.match(requests.at(-1)!.url,/^\/custom\?/);
      const reader:Actor={id:'search-reader-fixture',name:'Search reader',type:'agent',scopes:['search:read']};assert.equal((await searchWeb(reader,{query:'agent fixture',serviceId:customId})).serviceId,customId);
    });
    await t.test('failures and malformed responses do not expose upstream diagnostics or secrets',async()=>{
      for(const current of ['http-error','bad-json','not-json','oversize']){mode=current;let error:unknown;try{await searchWeb(owner,{query:'failure fixture',serviceId:customId});}catch(e){error=e;}assert.ok(error instanceof WorkbenchError);const body=await errorResponse(error).json();assert.equal(JSON.stringify(body).includes(secret),false);assert.equal(JSON.stringify(body).includes('upstream echo'),false);}
      mode='ok';
    });
    await t.test('redirects are not followed and query plus credentials stay at the chosen endpoint',async()=>{
      mode='redirect';await assert.rejects(searchWeb(owner,{query:'PRIVATE_REDIRECT_QUERY',serviceId:customId}),(e:any)=>e.status===502);assert.equal(receiverHits,0);mode='ok';
    });
    await t.test('timeout includes stalled response bodies and empty results remain truthful',async()=>{
      mode='timeout';await assert.rejects(searchWeb(owner,{query:'timeout fixture',serviceId:customId}),(e:any)=>e.status===504&&e.code==='search_timeout');mode='empty';assert.deepEqual((await searchWeb(owner,{query:'empty fixture',serviceId:customId})).results,[]);mode='ok';
    });
  }finally{await close(server);await close(receiver);}
});
