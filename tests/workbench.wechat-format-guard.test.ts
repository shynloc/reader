import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {rename} from 'node:fs/promises';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import sharp from 'sharp';
import {listenFetchFixture} from './helpers/fetch-fixture';
import {formatPlatform} from '../src/lib/platform-format';
import {createRecord,deleteRecord,getRecord,updateRecord} from '../src/lib/workbench/records';
import {assetStoragePath,storeUploadedAsset} from '../src/lib/workbench/assets';
import {executePublicationTask,freezeVariant,preparePublication,publicationAction,wechatFormatGuard} from '../src/lib/workbench/publishing';
import {preparePublicationBatch,startPublicationBatchRow} from '../src/lib/workbench/publication-batches';
import type {Actor,RecordData,WBRecord} from '../src/lib/workbench/types';
const {JSDOM}=createRequire(__filename)('jsdom') as {JSDOM:new(html:string)=>{window:{document:Document}}};

mkdirSync(join(process.cwd(),'var'),{recursive:true});
delete process.env.DATABASE_URL;
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-wechat-format-guard-'));
process.env.WB_MASTER_KEY=randomBytes(32).toString('hex');
Object.assign(process.env,{NODE_ENV:'test',WB_WORKER_DISABLED:'1'});
const owner:Actor={id:'wechat-format-guard-owner',name:'Format fixture',type:'owner',scopes:['*']};
const canonical=(value:unknown):string=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as RecordData)[key])).join(',')+'}':JSON.stringify(value);
const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');

test('WeChat rendering is frozen for new tasks and batches while legacy tasks remain compatible',async t=>{
  let requests=0,holdCapability:Promise<void>|undefined,onCapabilityBlocked:(()=>void)|undefined;const sent:RecordData[]=[];
  const server=createServer(async(req,res)=>{
    requests++;
    if(req.url==='/capabilities') {const hold=holdCapability;if(hold){holdCapability=undefined;onCapabilityBlocked?.();await hold;}res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({protocol:'reader-publisher-v1',platforms:['wechat'],actions:['draft','publish']}));return;}
    if(req.method==='POST'&&req.url==='/publications') {const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));sent.push(JSON.parse(Buffer.concat(chunks).toString()));res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({id:'fixture-'+sent.length,status:'draft'}));return;}
    res.writeHead(404);res.end();
  });
  await listenFetchFixture(server);
  try{
    const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
    const connector=await createRecord('connectors',{name:'Fixture',transport:'http',baseUrl:base,timeoutMs:10000},owner);
    const account=await createRecord('accounts',{name:'Fixture',platform:'wechat',connectorId:connector.id,timezone:'Asia/Shanghai'},owner);
    const project=await createRecord('projects',{title:'Fixture'},owner);
    const variant=async(theme:string)=>createRecord('variants',{projectId:project.id,platform:'wechat',title:'标题',body:'## 小节\n\n**原文**',theme,cover:'fixture-cover'},owner);
    const prepare=(item:WBRecord,action='draft')=>preparePublication(owner,{variantId:item.id,revision:item.revision,accountId:account.id,action,...(action==='schedule'?{scheduledAt:new Date(Date.now()+120000).toISOString()}: {})});
    const due=async(item:WBRecord)=>updateRecord('tasks',item.id,{scheduledAt:'2001-01-01T00:00:00.000Z'},item.revision,owner,{allowPublicationMutation:true});

    await t.test('preview and actual local fixture payload match for every new theme',async()=>{
      for(const theme of ['red-white-v1','graphite-v1','warm-orange-v1']){
        const item=await variant(theme),result=await prepare(item),frozen=result.item.data.snapshot as Parameters<typeof formatPlatform>[0];
        assert.deepEqual(result.item.data.wechatFormatGuard,wechatFormatGuard(frozen));
        assert.equal((sent.at(-1)?.content as RecordData).html,formatPlatform(frozen).html);
        assert.equal(frozen.body,item.data.body);assert.equal(frozen.theme,theme);
      }
    });
    await t.test('scheduled task uses frozen formatting after the editable variant changes',async()=>{
      const item=await variant('red-white-v1'),prepared=await prepare(item,'schedule'),frozen=prepared.item.data.snapshot as Parameters<typeof formatPlatform>[0];
      await updateRecord('variants',item.id,{theme:'graphite-v1',body:'改动后的内容'},item.revision,owner);
      const ready=await due(prepared.item),before=sent.length,result=await executePublicationTask(ready.id,owner);
      assert.equal(sent.length,before+1);assert.equal((sent.at(-1)?.content as RecordData).html,formatPlatform(frozen).html);assert.equal((result.item.data.snapshot as RecordData).body,'## 小节\n\n**原文**');
    });
    await t.test('changed or malformed guard refuses before any connector contact',async()=>{
      for(const guard of [{version:'wechat-html-sha256-v1',hash:'0'.repeat(64)},null,{version:'other',hash:'a'.repeat(64)}]){
        const item=await variant('warm-orange-v1'),prepared=await prepare(item,'schedule');
        const changed=await updateRecord('tasks',prepared.item.id,{wechatFormatGuard:guard},prepared.item.revision,owner,{allowPublicationMutation:true}),ready=await due(changed),before=requests;
        const result=await executePublicationTask(ready.id,owner);assert.equal(requests,before);assert.equal(result.item.data.status,'failed');assert.match(String(result.item.data.message),/排版/);
      }
    });
    await t.test('a task frozen with the previously malformed image output refuses before connector contact',async()=>{
      const item=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'标题',body:'![a>b](https://example.test/image.png)',theme:'red-white-v1',cover:'fixture-cover'},owner);
      const prepared=await prepare(item,'schedule');
      // Captured from the previous formatter for this exact HTML, before the fix.
      const previous={version:'wechat-html-sha256-v1',hash:'488d5a31451e3bbc3074bd6c239aa2350a3268ad21cd7a82818627340b2978a4'};
      assert.notDeepEqual(prepared.item.data.wechatFormatGuard,previous);
      const altered=await updateRecord('tasks',prepared.item.id,{wechatFormatGuard:previous},prepared.item.revision,owner,{allowPublicationMutation:true}),ready=await due(altered),before=requests;
      const result=await executePublicationTask(ready.id,owner);assert.equal(requests,before);assert.equal(result.item.data.status,'failed');assert.match(String(result.item.data.message),/排版/);
    });
    await t.test('unknown and invalid theme values cannot create new tasks or batches',async()=>{
      for(const theme of ['future-v9',7,{bad:'theme'},false]){
        const item=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'标题',body:'正文',theme,cover:'fixture-cover'},owner);
        let before=requests;
        for(const action of ['manual','draft','schedule'])await assert.rejects(()=>prepare(item,action),(error:any)=>error.code==='unknown_wechat_theme');
        assert.equal(requests,before);
        for(const action of ['manual','draft'])await assert.rejects(()=>preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'unknown-theme-'+String(action)+'-'+item.id,rows:[{variantId:item.id,revision:item.revision,accountId:account.id,action}]}),(error:any)=>error.code==='unknown_wechat_theme');
        assert.equal(requests,before);
      }
    });
    await t.test('legacy theme formatting that corrupts attributes is rejected before task or batch creation',async()=>{
      for(const theme of ['editorial','klein','ember'])for(const body of ['![a>b](https://example.test/image.png)','<img src="https://example.test/a>b.png" alt="图">']){
        const item=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'标题',body,theme,cover:'fixture-cover'},owner),before=requests;
        for(const action of ['manual','draft'])await assert.rejects(()=>prepare(item,action),(error:any)=>error.code==='wechat_content_changed');
        await assert.rejects(()=>preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'broken-legacy-'+item.id,rows:[{variantId:item.id,revision:item.revision,accountId:account.id,action:'draft'}]}),(error:any)=>error.code==='wechat_content_changed');
        assert.equal(requests,before);
      }
    });
    await t.test('missing image sources are rejected before HTTP preparation or batch creation',async()=>{
      for(const body of ['<img src="" alt="空">','<img alt="缺失">','<img src="javascript:alert(1)" alt="被净化">']){
        const item=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'缺图',body,theme:'red-white-v1',cover:'fixture-cover'},owner),before=requests;
        await assert.rejects(()=>prepare(item),(error:any)=>error.code==='missing_image_source');
        await assert.rejects(()=>preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'missing-image-'+item.id,rows:[{variantId:item.id,revision:item.revision,accountId:account.id,action:'draft'}]}),(error:any)=>error.code==='missing_image_source');assert.equal(requests,before);
        const manual=await prepare(item,'manual');assert.equal(manual.item.data.status,'manual');assert.equal(manual.item.data.manualWechatHtml,formatPlatform(manual.item.data.snapshot as any).html);
        const manualBatch=await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'manual-missing-image-'+item.id,rows:[{variantId:item.id,revision:item.revision,accountId:account.id,action:'manual'}]});assert.equal(manualBatch.batch.rows[0].action,'manual');assert.equal(requests,before);
        const safe=await variant('editorial'),prepared=await prepare(safe,'schedule'),data={...prepared.item.data},snapshot={...(data.snapshot as RecordData),body};data.snapshot=snapshot;data.snapshotHash=digest(snapshot);delete data.wechatFormatGuard;
        const old=await updateRecord('tasks',prepared.item.id,data,prepared.item.revision,owner,{allowPublicationMutation:true,replace:true}),ready=await due(old),count=requests,result=await executePublicationTask(ready.id,owner);
        assert.equal(requests,count);assert.equal(result.item.data.status,'failed');assert.match(String(result.item.data.message),/图片缺少有效地址/);
      }
    });
    await t.test('a legacy scheduled task without the new field retains existing behavior',async()=>{
      const item=await variant('editorial'),prepared=await prepare(item,'schedule'),data={...prepared.item.data};delete data.wechatFormatGuard;
      const legacy=await updateRecord('tasks',prepared.item.id,data,prepared.item.revision,owner,{allowPublicationMutation:true,replace:true}),ready=await due(legacy),before=sent.length;
      const result=await executePublicationTask(ready.id,owner);assert.equal(sent.length,before+1);assert.notEqual(result.item.data.status,'failed');assert.equal(Object.hasOwn(result.item.data,'wechatFormatGuard'),false);
    });
    await t.test('a previously frozen unknown theme remains executable without a format guard',async()=>{
      const item=await variant('editorial'),prepared=await prepare(item,'schedule'),data={...prepared.item.data};
      const snapshot={...(data.snapshot as RecordData),theme:'historical-unrecognized'};
      data.snapshot=snapshot;data.snapshotHash=digest(snapshot);delete data.wechatFormatGuard;
      const old=await updateRecord('tasks',prepared.item.id,data,prepared.item.revision,owner,{allowPublicationMutation:true,replace:true}),ready=await due(old),before=sent.length;
      const result=await executePublicationTask(ready.id,owner);assert.equal(sent.length,before+1);assert.notEqual(result.item.data.status,'failed');assert.equal((sent.at(-1)?.content as RecordData).html,formatPlatform(snapshot as Parameters<typeof formatPlatform>[0]).html);
    });
    await t.test('a legacy task with corrupted markup is stopped before connector contact',async()=>{
      for(const theme of ['editorial','klein','ember']){
        const item=await variant(theme),prepared=await prepare(item,'schedule'),data={...prepared.item.data},snapshot={...(data.snapshot as RecordData),body:'![a>b](https://example.test/image.png)'};
        data.snapshot=snapshot;data.snapshotHash=digest(snapshot);delete data.wechatFormatGuard;
        const old=await updateRecord('tasks',prepared.item.id,data,prepared.item.revision,owner,{allowPublicationMutation:true,replace:true}),ready=await due(old),before=requests,result=await executePublicationTask(ready.id,owner);
        assert.equal(requests,before);assert.equal(result.item.data.status,'failed');assert.match(String(result.item.data.message),/未能完整保留/);
      }
    });
    await t.test('legacy duplicate keeps the same task despite its original idempotency fingerprint',async()=>{
      for(const action of ['manual','schedule']){
        const item=await variant('editorial'),input={variantId:item.id,revision:item.revision,accountId:account.id,action,...(action==='schedule'?{scheduledAt:new Date(Date.now()+180000).toISOString()}: {})};
        const first=await preparePublication(owner,input),data={...first.item.data};delete data.wechatFormatGuard;
        const legacy=await updateRecord('tasks',first.item.id,data,first.item.revision,owner,{allowPublicationMutation:true,replace:true}),before=requests;
        const again=await preparePublication(owner,input);assert.equal(again.item.id,legacy.id);assert.equal(Object.hasOwn(again.item.data,'wechatFormatGuard'),false);assert.equal(requests,before);
      }
    });
    await t.test('guard drift is rejected on duplicate prepare and retry before capability discovery',async()=>{
      const item=await variant('red-white-v1'),scheduledAt=new Date(Date.now()+180000).toISOString(),input={variantId:item.id,revision:item.revision,accountId:account.id,action:'schedule',scheduledAt};
      const first=await preparePublication(owner,input),changed=await updateRecord('tasks',first.item.id,{wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:'0'.repeat(64)}},first.item.revision,owner,{allowPublicationMutation:true});
      let before=requests;await assert.rejects(()=>preparePublication(owner,input),(error:any)=>error.code==='wechat_format_changed');assert.equal(requests,before);
      const failed=await updateRecord('tasks',changed.id,{status:'failed',scheduledAt:null},changed.revision,owner,{allowPublicationMutation:true});
      before=requests;await assert.rejects(()=>publicationAction(owner,{taskId:failed.id,revision:failed.revision,action:'retry'}),(error:any)=>error.code==='wechat_format_changed');assert.equal(requests,before);
    });
    await t.test('a reused task cannot hide a changed account connector',async()=>{
      const alternate=await createRecord('connectors',{name:'Alternate',transport:'http',baseUrl:base,timeoutMs:10000},owner),otherAccount=await createRecord('accounts',{name:'Other',platform:'wechat',connectorId:connector.id,timezone:'Asia/Shanghai'},owner);
      const item=await variant('graphite-v1'),input={variantId:item.id,revision:item.revision,accountId:otherAccount.id,action:'schedule',scheduledAt:new Date(Date.now()+180000).toISOString()};
      await preparePublication(owner,input);await updateRecord('accounts',otherAccount.id,{connectorId:alternate.id},otherAccount.revision,owner);
      const before=requests;await assert.rejects(()=>preparePublication(owner,input),(error:any)=>error.code==='connector_changed');assert.equal(requests,before);
    });
    await t.test('concurrent first preparation rechecks the persisted task after capability discovery',async()=>{
      const item=await variant('red-white-v1'),scheduledAt=new Date(Date.now()+180000).toISOString(),input={variantId:item.id,revision:item.revision,accountId:account.id,action:'schedule',scheduledAt};
      let release!:()=>void,started!:()=>void;
      holdCapability=new Promise<void>(resolve=>{release=resolve;});const entered=new Promise<void>(resolve=>{started=resolve;});onCapabilityBlocked=started;
      const first=preparePublication(owner,input).then(()=>null,error=>error);
      await entered;const before=sent.length;
      try{
        const second=await preparePublication(owner,input);
        await updateRecord('tasks',second.item.id,{wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:'0'.repeat(64)}},second.item.revision,owner,{allowPublicationMutation:true});
      }finally{release();onCapabilityBlocked=undefined;}
      const result=await first;assert.equal(result?.code,'wechat_format_changed');assert.equal(sent.length,before);
    });
    await t.test('batch freezes formatting locally and refuses drift before contacting a connector',async()=>{
      const item=await variant('graphite-v1'),before=requests,prepared=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'wechat-format-batch-fixture',rows:[{variantId:item.id,revision:item.revision,accountId:account.id,action:'draft'}]})).batch;
      assert.equal(requests,before);assert.deepEqual(prepared.rows[0].wechatFormatGuard,wechatFormatGuard(prepared.rows[0].snapshot as Parameters<typeof formatPlatform>[0]));
      const stored=await getRecord('publicationBatches',prepared.id,owner),rows=structuredClone(stored.data.rows) as RecordData[];
      rows[0].wechatFormatGuard={version:'wechat-html-sha256-v1',hash:'0'.repeat(64)};
      const altered=await updateRecord('publicationBatches',stored.id,{rows},stored.revision,owner,{allowPublicationBatchMutation:true}),count=requests;
      const result=await startPublicationBatchRow(owner,altered.id,'row-1',{batchRevision:altered.revision,confirmed:true});
      assert.equal(requests,count);assert.equal(result.batch.rows[0].status,'uncertain');assert.match(String(result.batch.rows[0].message),/排版/);
    });
    await t.test('new batch starts with the identical guard and a legacy batch remains executable',async()=>{
      for(const legacy of [false,true]){
        const item=await variant('warm-orange-v1'),prepared=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'wechat-format-batch-'+(legacy?'legacy':'new'),rows:[{variantId:item.id,revision:item.revision,accountId:account.id,action:'draft'}]})).batch;
        const stored=await getRecord('publicationBatches',prepared.id,owner),rows=structuredClone(stored.data.rows) as RecordData[];
        let batch=stored;if(legacy){delete rows[0].wechatFormatGuard;batch=await updateRecord('publicationBatches',stored.id,{rows},stored.revision,owner,{allowPublicationBatchMutation:true});}
        const before=sent.length,result=await startPublicationBatchRow(owner,batch.id,'row-1',{batchRevision:batch.revision,confirmed:true});
        assert.equal(sent.length,before+1);assert.equal(result.batch.rows[0].status,'complete');
        assert.equal((sent.at(-1)?.content as RecordData).html,formatPlatform(prepared.rows[0].snapshot as Parameters<typeof formatPlatform>[0]).html);
        if(!legacy)assert.deepEqual((result.task!.data as RecordData).wechatFormatGuard,prepared.rows[0].wechatFormatGuard);
      }
    });
    await t.test('previously prepared unguarded batch with an unknown theme remains executable',async()=>{
      const original=await variant('editorial'),prepared=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'legacy-unknown-theme-batch',rows:[{variantId:original.id,revision:original.revision,accountId:account.id,action:'draft'}]})).batch;
      const variantWithOldTheme=await updateRecord('variants',original.id,{theme:'historical-unrecognized'},original.revision,owner);
      const stored=await getRecord('publicationBatches',prepared.id,owner),rows=structuredClone(stored.data.rows) as RecordData[],row=rows[0];
      row.variantRevision=variantWithOldTheme.revision;row.snapshot=freezeVariant(variantWithOldTheme,account);row.snapshotHash=digest(row.snapshot);delete row.wechatFormatGuard;
      row.taskId='publication-'+digest({variantId:variantWithOldTheme.id,revision:variantWithOldTheme.revision,accountId:account.id,action:'draft',effectiveAction:'draft',scheduledAt:null});
      const old=await updateRecord('publicationBatches',stored.id,{rows},stored.revision,owner,{allowPublicationBatchMutation:true}),before=sent.length;
      const result=await startPublicationBatchRow(owner,old.id,'row-1',{batchRevision:old.revision,confirmed:true});assert.equal(result.batch.rows[0].status,'complete');assert.equal(sent.length,before+1);
    });
    await t.test('new batch does not mistake an old unguarded task for its newly frozen formatting',async()=>{
      const item=await variant('graphite-v1'),old=await prepare(item,'draft'),oldData={...old.item.data};delete oldData.wechatFormatGuard;
      await updateRecord('tasks',old.item.id,oldData,old.item.revision,owner,{allowPublicationMutation:true,replace:true});
      const prepared=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'wechat-format-batch-existing-old',rows:[{variantId:item.id,revision:item.revision,accountId:account.id,action:'draft'}]})).batch;
      const before=requests,result=await startPublicationBatchRow(owner,prepared.id,'row-1',{batchRevision:prepared.revision,confirmed:true});
      assert.equal(requests,before);assert.equal(result.batch.rows[0].status,'uncertain');assert.equal(result.task!.id,old.item.id);
    });
    await t.test('mock MCP drafts and native continuation check format guards before reconnecting',async()=>{
      let mcpRequests=0,onCover:(()=>Promise<void>)|undefined;const calls:Array<{name:string;arguments:RecordData}>=[];
      const mcp=createServer(async(req,res)=>{
        mcpRequests++;if(req.method!=='POST'){res.writeHead(405);res.end();return;}
        const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const rpc=JSON.parse(Buffer.concat(chunks).toString());
        const reply=(result:unknown)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result}));};
        if(rpc.method==='initialize'){reply({protocolVersion:rpc.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local-theme-fixture',version:'1'}});return;}
        if(rpc.method.startsWith('notifications/')){res.writeHead(202);res.end();return;}
        if(rpc.method==='tools/list'){reply({tools:[{name:'create_draft',inputSchema:{type:'object',properties:{title:{type:'string'},content:{type:'string'},thumb_media_id:{type:'string'}},required:['title','content','thumb_media_id']}},{name:'publish_draft',inputSchema:{type:'object',properties:{media_id:{type:'string'},confirmed:{type:'boolean'}},required:['media_id','confirmed']}},{name:'upload_image_from_url',inputSchema:{type:'object',properties:{url:{type:'string'},kind:{type:'string'},filename:{type:'string'}},required:['url','kind']}},{name:'upload_image_staging',inputSchema:{type:'object',properties:{image_base64:{type:'string'},kind:{type:'string'},filename:{type:'string'}},required:['image_base64','kind']}}]});return;}
        if(rpc.method==='tools/call'){calls.push(rpc.params);if(rpc.params.arguments.kind==='thumb'&&onCover){const callback=onCover;onCover=undefined;await callback();}reply({content:[{type:'text',text:JSON.stringify(rpc.params.name==='create_draft'?{media_id:'fixture-draft-'+calls.length}:['upload_image_from_url','upload_image_staging'].includes(rpc.params.name)?rpc.params.arguments.kind==='thumb'?{media_id:'fixture-cover'}:{url:'https://mmbiz.qpic.cn/fixture?a=1&b=2'}:{publish_id:'fixture-publish-'+calls.length})}]});return;}
        reply({});
      });
      await listenFetchFixture(mcp);
      try{
        const address='http://127.0.0.1:'+(mcp.address() as {port:number}).port;
        const conn=await createRecord('connectors',{name:'MCP fixture',transport:'mcp',baseUrl:address,timeoutMs:10000},owner);
        const acct=await createRecord('accounts',{name:'MCP fixture',platform:'wechat',connectorId:conn.id},owner);
        const item=await variant('red-white-v1'),input={variantId:item.id,revision:item.revision,accountId:acct.id};
        const draft=await preparePublication(owner,{...input,action:'draft'}),frozen=draft.item.data.snapshot as Parameters<typeof formatPlatform>[0];
        assert.equal(calls.at(-1)?.name,'create_draft');assert.equal(calls.at(-1)?.arguments.content,formatPlatform(frozen).html);assert.deepEqual(draft.item.data.wechatFormatGuard,wechatFormatGuard(frozen));
        for(const theme of ['graphite-v1','warm-orange-v1']){
          const other=await variant(theme),result=await preparePublication(owner,{variantId:other.id,revision:other.revision,accountId:acct.id,action:'draft'}),otherFrozen=result.item.data.snapshot as Parameters<typeof formatPlatform>[0];
          assert.equal(calls.at(-1)?.name,'create_draft');assert.equal(calls.at(-1)?.arguments.content,formatPlatform(otherFrozen).html);assert.deepEqual(result.item.data.wechatFormatGuard,wechatFormatGuard(otherFrozen));
        }
        for(const badImage of ['<img src="" alt="空">','<img alt="缺失">','<img src="javascript:alert(1)" alt="被净化">']){
          const broken=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'缺图',body:badImage,theme:'red-white-v1',cover:'https://example.test/cover.png'},owner),before=calls.length,count=mcpRequests;
          await assert.rejects(()=>preparePublication(owner,{variantId:broken.id,revision:broken.revision,accountId:acct.id,action:'draft'}),(error:any)=>error.code==='missing_image_source');
          assert.equal(calls.length,before);assert.equal(mcpRequests,count);
        }
        for(const badImage of ['<img src="data:image/png;base64,AAAA" alt="data">','<img src="/missing.png" alt="相对路径">','<img src="/api/workbench/assets/asset-00000000-0000-4000-8000-000000000000" alt="缺失素材">']){
          const broken=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'图片来源不支持',body:badImage,theme:'red-white-v1',cover:'https://example.test/cover.png'},owner),before=calls.length;
          if(badImage.includes('/api/workbench/assets/'))await assert.rejects(()=>preparePublication(owner,{variantId:broken.id,revision:broken.revision,accountId:acct.id,action:'draft'}));
          else{const rejected=await preparePublication(owner,{variantId:broken.id,revision:broken.revision,accountId:acct.id,action:'draft'});assert.equal(rejected.item.data.status,'failed');assert.equal(rejected.item.data.uploads,undefined);}
          assert.equal(calls.length,before);
        }
        const cacheBytes=await sharp({create:{width:2,height:2,channels:3,background:'#444444'}}).png().toBuffer();
        const cachedAsset=await storeUploadedAsset(new Request('http://127.0.0.1/api/workbench/assets',{method:'POST',headers:{'content-type':'image/png','x-file-name':'cached.png'},body:new Uint8Array(cacheBytes)}),owner),vanished=String(cachedAsset.data.url),cachedItem=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'已上传素材',body:`<img src="${vanished}">`,theme:'red-white-v1',cover:'fixture-cover'},owner);
        const queuedCached=await preparePublication(owner,{variantId:cachedItem.id,revision:cachedItem.revision,accountId:acct.id,action:'schedule',scheduledAt:new Date(Date.now()+120000).toISOString()});
        const cacheKey=digest({url:vanished,kind:'content'}),cacheEntry=(queuedCached.item.data.wechatMediaGuard as {assets:RecordData[]}).assets[0];
        const withCache=await updateRecord('tasks',queuedCached.item.id,{uploads:{[cacheKey]:'https://mmbiz.qpic.cn/cached.png'},wechatUploadBindings:{[cacheKey]:cacheEntry}},queuedCached.item.revision,owner,{allowPublicationMutation:true}),readyCached=await due(withCache),cacheBefore=calls.length;
        const cached=await executePublicationTask(readyCached.id,owner),cacheCalls=calls.slice(cacheBefore);assert.equal(cached.item.data.status,'submitted');assert.equal(cacheCalls.filter(call=>call.name==='upload_image_from_url').length,0);assert.match(String(cacheCalls.find(call=>call.name==='create_draft')?.arguments.content),/mmbiz\.qpic\.cn\/cached\.png/);
        const unavailableItem=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'缓存原图不可读',body:`<img src="${vanished}">`,theme:'red-white-v1',cover:'fixture-cover'},owner),unavailableTask=await preparePublication(owner,{variantId:unavailableItem.id,revision:unavailableItem.revision,accountId:acct.id,action:'schedule',scheduledAt:new Date(Date.now()+120000).toISOString()}),unavailableEntry=(unavailableTask.item.data.wechatMediaGuard as {assets:RecordData[]}).assets[0];
        const unavailable=await updateRecord('tasks',unavailableTask.item.id,{uploads:{[cacheKey]:'https://mmbiz.qpic.cn/cached.png'},wechatUploadBindings:{[cacheKey]:unavailableEntry}},unavailableTask.item.revision,owner,{allowPublicationMutation:true}),unavailableReady=await due(unavailable),assetFile=await assetStoragePath(String(cachedAsset.data.storageKey)),parkedFile=assetFile+'.missing-fixture';
        await rename(assetFile,parkedFile);try{const before=mcpRequests,result=await executePublicationTask(unavailableReady.id,owner);assert.equal(result.item.data.status,'failed');assert.equal(mcpRequests,before);}finally{await rename(parkedFile,assetFile);}
        const coverBytes=await sharp({create:{width:2,height:2,channels:3,background:'#f05020'}}).png().toBuffer(),bodyBytes=await sharp({create:{width:3,height:2,channels:3,background:'#002fa7'}}).png().toBuffer();
        const createAsset=(bytes:Buffer,name:string)=>storeUploadedAsset(new Request('http://127.0.0.1/api/workbench/assets',{method:'POST',headers:{'content-type':'image/png','x-file-name':name},body:new Uint8Array(bytes)}),owner);
        const pair=async()=>({first:await createAsset(coverBytes,'first.png'),second:await createAsset(bodyBytes,'second.png')});
        const replace=async(first:WBRecord,second:WBRecord)=>updateRecord('assets',first.id,{storageKey:second.data.storageKey,sha256:second.data.sha256,mime:second.data.mime},first.revision,owner);
        {
          const {first}=await pair(),encodedReference=String(first.data.url).replace('asset-','%61sset-'),entry=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'HTTP 私有图片',body:`![图](${encodedReference})`,theme:'red-white-v1',cover:'fixture-cover'},owner),before=sent.length;
          const result=await preparePublication(owner,{variantId:entry.id,revision:entry.revision,accountId:account.id,action:'draft'});assert.equal(result.item.data.status,'failed');assert.match(String(result.item.data.message),/私有素材/);assert.equal(sent.length,before);
        }
        {
          const {first,second}=await pair(),assetURL=String(first.data.url),entry=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'排期冻结',body:`![图](${assetURL})`,theme:'red-white-v1',cover:first.id},owner),at=new Date(Date.now()+120000).toISOString();
          const input={variantId:entry.id,revision:entry.revision,accountId:acct.id,action:'schedule',scheduledAt:at},prepared=await preparePublication(owner,input),guard=prepared.item.data.wechatMediaGuard as {assets:RecordData[]};
          assert.equal(guard.assets.length,2);assert.ok(guard.assets.every(x=>x.id===first.id&&x.sha256===first.data.sha256&&x.mime==='image/png'));
          await replace(first,second);let before=mcpRequests;await assert.rejects(()=>preparePublication(owner,input),(error:any)=>error.code==='wechat_media_changed');assert.equal(mcpRequests,before);
          const ready=await due(prepared.item);before=mcpRequests;const changed=await executePublicationTask(ready.id,owner);assert.equal(changed.item.data.status,'failed');assert.match(String(changed.item.data.message),/素材.*不一致/);assert.equal(mcpRequests,before);
        }
        {
          const {first,second}=await pair(),entry=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'批次冻结',body:`![图](${first.data.url})`,theme:'red-white-v1',cover:'fixture-cover'},owner);
          const batch=(await preparePublicationBatch(owner,{projectId:project.id,idempotencyKey:'private-media-batch-'+entry.id,rows:[{variantId:entry.id,revision:entry.revision,accountId:acct.id,action:'draft'}]})).batch;
          assert.equal((batch.rows[0].wechatMediaGuard as {assets:RecordData[]}).assets[0].sha256,first.data.sha256);await replace(first,second);
          const before=mcpRequests,result=await startPublicationBatchRow(owner,batch.id,'row-1',{batchRevision:batch.revision,confirmed:true});assert.equal(result.batch.rows[0].status,'uncertain');assert.match(String(result.batch.rows[0].message),/素材.*不一致/);assert.equal(mcpRequests,before);
        }
        {
          const {first,second}=await pair(),entry=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'已有草稿冻结',body:`![图](${first.data.url})`,theme:'red-white-v1',cover:'fixture-cover'},owner),input={variantId:entry.id,revision:entry.revision,accountId:acct.id};
          const draft=await preparePublication(owner,{...input,action:'draft'});assert.equal(draft.item.data.status,'draft');assert.ok(draft.item.data.wechatUploadBindings);await replace(first,second);
          const before=mcpRequests;await assert.rejects(()=>preparePublication(owner,{...input,action:'publish',fromDraftTaskId:draft.item.id}),(error:any)=>error.code==='wechat_media_changed');assert.equal(mcpRequests,before);
        }
        for(const bad of ['legacy','unbound','wrong']){
          const {first}=await pair(),url=String(first.data.url),entry=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'缓存核验',body:`![图](${url})`,theme:'red-white-v1',cover:'https://example.test/uncached-cover.png'},owner),queued=await preparePublication(owner,{variantId:entry.id,revision:entry.revision,accountId:acct.id,action:'schedule',scheduledAt:new Date(Date.now()+120000).toISOString()}),data={...queued.item.data};
          if(bad==='legacy')delete data.wechatMediaGuard;else{const key=digest({url,kind:'content'});data.uploads={[key]:'https://mmbiz.qpic.cn/old.png'};if(bad==='wrong')data.wechatUploadBindings={[key]:{...(data.wechatMediaGuard as {assets:RecordData[]}).assets[0],sha256:'0'.repeat(64)}};}
          const altered=await updateRecord('tasks',queued.item.id,data,queued.item.revision,owner,{allowPublicationMutation:true,replace:true}),ready=await due(altered),before=mcpRequests,result=await executePublicationTask(ready.id,owner);
          assert.equal(result.item.data.status,'failed');assert.match(String(result.item.data.message),/素材/);assert.equal(mcpRequests,before);
        }
        for(const bad of ['version','missing','extra','mime','role']){
          const {first}=await pair(),entry=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'清单篡改',body:`![图](${first.data.url})`,theme:'red-white-v1',cover:'fixture-cover'},owner),queued=await preparePublication(owner,{variantId:entry.id,revision:entry.revision,accountId:acct.id,action:'schedule',scheduledAt:new Date(Date.now()+120000).toISOString()}),guard=structuredClone(queued.item.data.wechatMediaGuard) as {version:string;assets:RecordData[]};
          if(bad==='version')guard.version='future';if(bad==='missing')guard.assets=[];if(bad==='extra')guard.assets.push({...guard.assets[0]});if(bad==='mime')guard.assets[0].mime='image/jpeg';if(bad==='role')guard.assets[0].kind='thumb';
          const altered=await updateRecord('tasks',queued.item.id,{wechatMediaGuard:guard},queued.item.revision,owner,{allowPublicationMutation:true}),ready=await due(altered),before=mcpRequests,result=await executePublicationTask(ready.id,owner);
          assert.equal(result.item.data.status,'failed');assert.match(String(result.item.data.message),/素材/);assert.equal(mcpRequests,before);
        }
        {
          const {first}=await pair(),origin='https://owner-fixture.test';process.env.APP_URL=origin;
          const url=origin+String(first.data.url),entry=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'源地址变化',body:`![图](${url})`,theme:'red-white-v1',cover:'fixture-cover'},owner),queued=await preparePublication(owner,{variantId:entry.id,revision:entry.revision,accountId:acct.id,action:'schedule',scheduledAt:new Date(Date.now()+120000).toISOString()});
          try{process.env.APP_URL='https://different-fixture.test';const ready=await due(queued.item),before=mcpRequests,result=await executePublicationTask(ready.id,owner);assert.equal(result.item.data.status,'failed');assert.equal(mcpRequests,before);}finally{delete process.env.APP_URL;}
          const foreign=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'来源未确认',body:`![图](${url})`,theme:'red-white-v1',cover:'fixture-cover'},owner),before=mcpRequests;
          await assert.rejects(()=>preparePublication(owner,{variantId:foreign.id,revision:foreign.revision,accountId:acct.id,action:'draft'}),(error:any)=>error.code==='wechat_media_origin_unverified');assert.equal(mcpRequests,before);
        }
        const coverAsset=await createAsset(coverBytes,'cover.png'),bodyAsset=await createAsset(bodyBytes,'body.png');
        const capturedItem=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'素材快照',body:`![原图](${bodyAsset.data.url})`,theme:'red-white-v1',cover:coverAsset.data.url},owner),captureBefore=calls.length;
        onCover=async()=>{await updateRecord('assets',bodyAsset.id,{storageKey:coverAsset.data.storageKey,sha256:coverAsset.data.sha256,mime:coverAsset.data.mime},bodyAsset.revision,owner);await deleteRecord('assets',coverAsset.id,coverAsset.revision,owner);};
        const capturedTask=await preparePublication(owner,{variantId:capturedItem.id,revision:capturedItem.revision,accountId:acct.id,action:'draft'}),captureCalls=calls.slice(captureBefore);
        assert.equal(capturedTask.item.data.status,'draft');assert.equal(captureCalls.filter(call=>call.name==='upload_image_staging').length,2);assert.equal(captureCalls[0].arguments.image_base64,coverBytes.toString('base64'));assert.equal(captureCalls[1].arguments.image_base64,bodyBytes.toString('base64'));
        for(const conflict of [false,true]){
          const legacyURL='https://example.test/legacy.png',body=conflict?`[原始链接](${legacyURL})\n\n![图片](${legacyURL})`:`![图片](${legacyURL})`;
          const legacyItem=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'旧任务',body,theme:'editorial',cover:'fixture-cover'},owner);
          const pending=await preparePublication(owner,{variantId:legacyItem.id,revision:legacyItem.revision,accountId:acct.id,action:'schedule',scheduledAt:new Date(Date.now()+120000).toISOString()}),legacyData={...pending.item.data};delete legacyData.wechatFormatGuard;
          const old=await updateRecord('tasks',pending.item.id,legacyData,pending.item.revision,owner,{allowPublicationMutation:true,replace:true}),ready=await due(old),before=calls.length,result=await executePublicationTask(ready.id,owner);
          if(conflict){assert.equal(result.item.data.status,'failed');assert.match(String(result.item.data.message),/历史任务.*正文或链接/);assert.equal(calls.length,before);assert.equal(result.item.data.uploads,undefined);}
          else{assert.equal(result.item.data.status,'submitted');assert.ok(calls.slice(before).some(call=>call.name==='upload_image_from_url'));}
        }
        const sourceURL='https://example.test/a>b.png?x=1&y=2',encoded='https://example.test/a>b.png?x=1&amp;y=2';
        const imageBody=`同一地址 ${encoded}\n\n<a href="${encoded}" title="${encoded}">原始链接</a>\n\n<section title="假标签 <img src='https://example.test/phantom.png'>">不上传假标签</section>\n\n<img alt="a>b" title="${encoded}" src="${encoded}">\n\n<img src="${encoded}" alt="第二张">\n\n<img src="https://mmbiz.qpic.cn/existing.png" alt="已上传">`;
        const imageItem=await createRecord('variants',{projectId:project.id,platform:'wechat',title:'图片',body:imageBody,theme:'red-white-v1',cover:'fixture-cover'},owner),callsBefore=calls.length;
        const imageTask=await preparePublication(owner,{variantId:imageItem.id,revision:imageItem.revision,accountId:acct.id,action:'draft'});
        assert.equal(imageTask.item.data.status,'draft');const imageCalls=calls.slice(callsBefore);assert.equal(imageCalls.filter(call=>call.name==='upload_image_from_url').length,1);assert.equal(imageCalls.find(call=>call.name==='upload_image_from_url')?.arguments.url,sourceURL);
        const resultHTML=String(imageCalls.find(call=>call.name==='create_draft')?.arguments.content),doc=new JSDOM(resultHTML).window.document;
        const original=new JSDOM(formatPlatform(imageTask.item.data.snapshot as Parameters<typeof formatPlatform>[0]).html).window.document;
        assert.equal(doc.querySelector('a[title]')!.getAttribute('href'),sourceURL);assert.equal(doc.querySelector('a[title]')!.getAttribute('title'),sourceURL);assert.equal(doc.body.textContent,original.body.textContent);
        const images=[...doc.querySelectorAll('img')];assert.equal(images.length,3);assert.equal(images[0].getAttribute('alt'),'a>b');assert.equal(images[0].getAttribute('title'),sourceURL);
        assert.equal(images[0].getAttribute('src'),'https://mmbiz.qpic.cn/fixture?a=1&b=2');assert.equal(images[1].getAttribute('src'),images[0].getAttribute('src'));assert.equal(images[2].getAttribute('src'),'https://mmbiz.qpic.cn/existing.png');
        original.querySelectorAll('img')[0].setAttribute('src',images[0].getAttribute('src')!);original.querySelectorAll('img')[1].setAttribute('src',images[1].getAttribute('src')!);assert.equal(doc.body.innerHTML,original.body.innerHTML);
        const published=await preparePublication(owner,{...input,action:'publish',fromDraftTaskId:draft.item.id});assert.equal(calls.at(-1)?.name,'publish_draft');
        const source=await getRecord('tasks',draft.item.id,owner),originalGuard=source.data.wechatFormatGuard;
        const altered=await updateRecord('tasks',source.id,{wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:'0'.repeat(64)}},source.revision,owner,{allowPublicationMutation:true});
        let before=mcpRequests;await assert.rejects(()=>preparePublication(owner,{...input,action:'publish',fromDraftTaskId:source.id}),(error:any)=>error.code==='wechat_format_changed');assert.equal(mcpRequests,before);
        const targetData={...published.item.data,status:'queued',calls:[],partialResults:[],remoteId:'',remoteDraftId:'',remoteWriteStartedAt:null,remoteWriteOutcome:null,requiresVerification:false};
        const queued=await createRecord('tasks',targetData,owner,{allowPublicationMutation:true});before=mcpRequests;
        const execution=await executePublicationTask(queued.id,owner);assert.equal(mcpRequests,before);assert.equal(execution.item.data.status,'failed');assert.match(String(execution.item.data.message),/排版/);
        before=mcpRequests;await assert.rejects(()=>publicationAction(owner,{taskId:execution.item.id,revision:execution.item.revision,action:'retry'}),(error:any)=>error.code==='wechat_format_changed');assert.equal(mcpRequests,before);
        await updateRecord('tasks',source.id,{wechatFormatGuard:originalGuard},altered.revision,owner,{allowPublicationMutation:true});
        const current=await getRecord('tasks',published.item.id,owner);await updateRecord('tasks',current.id,{wechatFormatGuard:{version:'wechat-html-sha256-v1',hash:'0'.repeat(64)}},current.revision,owner,{allowPublicationMutation:true});
        before=mcpRequests;await assert.rejects(()=>preparePublication(owner,{...input,action:'publish',fromDraftTaskId:source.id}),(error:any)=>error.code==='wechat_format_changed');assert.equal(mcpRequests,before);
      }finally{await new Promise<void>(resolve=>mcp.close(()=>resolve()));}
    });
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
