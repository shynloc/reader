import {after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync} from 'node:fs';
import {lstat,readFile,readdir,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import sharp from 'sharp';
import {GET as list,POST as upload} from '../src/app/api/workbench/assets/route';
import {GET as get,DELETE as archive} from '../src/app/api/workbench/assets/[id]/route';
import {assetStoragePath,detectImageMime,loadAssetForPublication,MAX_ASSET_BYTES,storeUploadedAsset} from '../src/lib/workbench/assets';
import {createAgent,requireActor,setupOwner} from '../src/lib/workbench/auth';
import {createRecord,getRecord} from '../src/lib/workbench/records';

mkdirSync(join(process.cwd(),'var'),{recursive:true});
process.env.LOCAL_PGLITE_PATH=mkdtempSync(join(process.cwd(),'var','wb-assets-test-'));
process.env.WB_MEDIA_DIR=mkdtempSync(join(process.cwd(),'var','wb-assets-media-test-'));
const origin='http://127.0.0.1:4177';process.env.APP_URL=origin;Object.assign(process.env,{NODE_ENV:'test'});
let cookie='',owner:Awaited<ReturnType<typeof requireActor>>,png:Buffer;
const request=(path:string,method='GET',body?:BodyInit,headers:Record<string,string>={})=>new Request(origin+path,{method,headers:{origin,...(cookie?{cookie}:{}),...headers},...(body===undefined?{}:{body})});
const context=(id:string)=>({params:Promise.resolve({id})});
after(async()=>{const state=globalThis as unknown as {readerEmbedded?:Promise<import('@electric-sql/pglite').PGlite>};const pending=state.readerEmbedded;if(pending)await (await pending).close();delete state.readerEmbedded;});

test('private assets validate bytes, persist originals and enforce actor scopes',async(t)=>{
  let id='',revision=0;
  await t.test('unauthenticated uploads and reads are rejected before file access',async()=>{
    png=await sharp({create:{width:3,height:2,channels:3,background:'#0030a7'}}).png().toBuffer();
    assert.equal((await list(request('/api/workbench/assets'))).status,401);
    assert.equal((await upload(request('/api/workbench/assets','POST',new Uint8Array(png),{'content-type':'image/png'}))).status,401);
    assert.equal((await get(request('/api/workbench/assets/asset-not-real'),context('asset-not-real'))).status,401);
    const result=await setupOwner(request('/api/workbench/auth/setup','POST'),{email:'assets@example.test',password:'Isolated assets fixture!2026',name:'Assets fixture'});cookie=result.cookie.split(';')[0];owner=await requireActor(request('/api/workbench/bootstrap'));
  });
  await t.test('expected owner rejects a changed session before reading or saving the image',async()=>{
    const before=await readdir(process.env.WB_MEDIA_DIR!),response=await upload(request('/api/workbench/assets','POST',new Uint8Array(png),{'content-type':'image/png','x-workbench-expected-owner':'different-owner'}));assert.equal(response.status,409);assert.equal((await response.json()).code,'expected_owner_mismatch');assert.deepEqual(await readdir(process.env.WB_MEDIA_DIR!),before);assert.equal((await (await list(request('/api/workbench/assets'))).json()).items.length,0);
  });
  await t.test('matching magic and successful decoding preserve the exact private original',async()=>{
    const response=await upload(request('/api/workbench/assets','POST',new Uint8Array(png),{'content-type':'image/png','x-file-name':encodeURIComponent('../../封面\r\n.html.png'),'x-workbench-expected-owner':owner.id}));assert.equal(response.status,201);
    const body=await response.json();id=body.item.id;revision=body.item.revision;assert.match(id,/^asset-/);assert.equal(body.item.data.mime,'image/png');assert.equal(body.item.data.size,png.length);assert.equal(body.item.data.width,3);assert.equal(body.item.data.height,2);assert.equal(body.item.data.name.includes('/'),false);assert.equal(body.item.data.name.includes('\r'),false);assert.equal(body.item.data.url,'/api/workbench/assets/'+id);
    const file=await assetStoragePath(body.item.data.storageKey);assert.deepEqual(await readFile(file),png);const info=await lstat(file);assert.equal(info.isFile(),true);if(process.platform!=='win32')assert.equal(info.mode&0o777,0o600);
    const asset=await loadAssetForPublication(id);assert.deepEqual(asset.buffer,png);assert.equal(asset.mime,'image/png');
  });
  await t.test('private download headers forbid sniffing and shared caching',async()=>{
    const response=await get(request('/api/workbench/assets/'+id),context(id));assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'image/png');assert.equal(response.headers.get('x-content-type-options'),'nosniff');assert.match(response.headers.get('cache-control')||'',/private.*no-store/);assert.match(response.headers.get('content-security-policy')||'',/sandbox/);assert.equal(response.headers.get('cross-origin-resource-policy'),'same-origin');assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
    assert.equal((await get(request('/api/workbench/assets/'+id,'GET',undefined,{'x-workbench-expected-owner':'different-owner'}),context(id))).status,409);
    assert.equal((await get(request('/api/workbench/assets/'+id,'GET',undefined,{'x-workbench-expected-owner':owner.id}),context(id))).status,200);
  });
  await t.test('SVG, HTML, corrupt images and MIME spoofing are rejected',async()=>{
    for(const [content,mime]of [['<svg xmlns="http://www.w3.org/2000/svg"/>','image/svg+xml'],['<html><script>alert(1)</script></html>','image/png']])assert.equal((await upload(request('/api/workbench/assets','POST',content,{'content-type':mime}))).status,415);
    assert.equal((await upload(request('/api/workbench/assets','POST',new Uint8Array(png),{'content-type':'image/jpeg'}))).status,415);
    const fake=Buffer.alloc(40);png.copy(fake,0,0,24);assert.equal(detectImageMime(fake),'image/png');assert.equal((await upload(request('/api/workbench/assets','POST',new Uint8Array(fake),{'content-type':'image/png'}))).status,415);
  });
  await t.test('all four supported formats use their real decoded MIME',async()=>{
    for(const [format,mime]of [['jpeg','image/jpeg'],['webp','image/webp'],['gif','image/gif']] as const){const bytes=await sharp(png)[format]().toBuffer();const result=await upload(request('/api/workbench/assets','POST',new Uint8Array(bytes),{'content-type':mime}));assert.equal(result.status,201);assert.equal((await result.json()).item.data.mime,mime);}
  });
  await t.test('stream byte counting rejects missing or misleading length headers over 10 MiB',async()=>{
    let cancelled=false;const stream=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array(MAX_ASSET_BYTES));controller.enqueue(new Uint8Array(1));},cancel(){cancelled=true;}});
    const streamed=new Request(origin+'/api/workbench/assets',{method:'POST',headers:{origin,cookie,'content-type':'image/png','content-length':'1'},body:stream,duplex:'half'} as RequestInit&{duplex:string});
    const result=await upload(streamed);assert.equal(result.status,413);assert.equal(cancelled,true);
    const huge=await upload(request('/api/workbench/assets','POST',new Uint8Array(png),{'content-type':'image/png','content-length':String(MAX_ASSET_BYTES+1)}));assert.equal(huge.status,413);
  });
  await t.test('paths and stored keys cannot escape the media directory',async()=>{
    for(const key of ['../secret','..\\secret','/etc/passwd','C:\\Windows\\win.ini','123.png'])await assert.rejects(assetStoragePath(key),/标识|路径/);
    assert.equal((await get(request('/api/workbench/assets/..%2Fsecret'),context('../secret'))).status,400);
    const fakeId='asset-11111111-1111-4111-8111-111111111111';await createRecord('assets',{name:'Fixture invalid path',mime:'image/png',storageKey:'../../secret',sha256:'x'},owner,{id:fakeId});
    assert.equal((await get(request('/api/workbench/assets/'+fakeId),context(fakeId))).status,400);
  });
  await t.test('a symlink inside media cannot redirect an asset read',async(t)=>{
    const key=randomUUID()+'.png',target=join(process.env.LOCAL_PGLITE_PATH!,'outside-image.png'),file=await assetStoragePath(key);
    await writeFile(target,png);
    try{await symlink(target,file,'file');}catch(error){if(['EPERM','ENOTSUP'].includes((error as NodeJS.ErrnoException).code||'')){t.skip('Host does not permit test symlinks');return;}throw error;}
    const linkId='asset-'+randomUUID();await createRecord('assets',{name:'Fixture symlink',mime:'image/png',storageKey:key,sha256:createHash('sha256').update(png).digest('hex')},owner,{id:linkId});
    assert.equal((await get(request('/api/workbench/assets/'+linkId),context(linkId))).status,400);
  });
  await t.test('stored byte tampering is rejected by the original checksum',async()=>{
    const result=await upload(request('/api/workbench/assets','POST',new Uint8Array(png),{'content-type':'image/png'}));const body=await result.json();
    const file=await assetStoragePath(body.item.data.storageKey),tampered=Buffer.from(png);tampered[tampered.length-1]^=1;await writeFile(file,tampered);
    assert.equal((await get(request('/api/workbench/assets/'+body.item.id),context(body.item.id))).status,415);
  });
  await t.test('read-only and write-only Agents have different file privileges',async()=>{
    const reader=await createAgent(owner,{name:'Asset read fixture',scopes:['assets:read']}),writer=await createAgent(owner,{name:'Asset write fixture',scopes:['assets:write']});
    assert.equal((await list(request('/api/workbench/assets','GET',undefined,{authorization:'Bearer '+reader.token}))).status,200);
    assert.equal((await get(request('/api/workbench/assets/'+id,'GET',undefined,{authorization:'Bearer '+reader.token,'x-workbench-expected-owner':owner.id}),context(id))).status,409);
    assert.equal((await upload(request('/api/workbench/assets','POST',new Uint8Array(png),{authorization:'Bearer '+reader.token,'content-type':'image/png'}))).status,403);
    assert.equal((await get(request('/api/workbench/assets/'+id,'GET',undefined,{authorization:'Bearer '+writer.token}),context(id))).status,403);
    assert.equal((await upload(request('/api/workbench/assets','POST',new Uint8Array(png),{authorization:'Bearer '+writer.token,'content-type':'image/png'}))).status,201);
    await assert.rejects(storeUploadedAsset(request('/api/workbench/assets','POST',new Uint8Array(png),{'content-type':'image/png'}),{...owner,type:'agent',scopes:[]}),/权限/);
  });
  await t.test('cookie writes require Origin and deletion preserves private draft references',async()=>{
    assert.equal((await upload(request('/api/workbench/assets','POST',new Uint8Array(png),{'content-type':'image/png',origin:'https://untrusted.example.test'}))).status,403);
    const wrong=await archive(request('/api/workbench/assets/'+id+'?revision=999','DELETE'),context(id));assert.equal(wrong.status,409);
    const deleted=await archive(request('/api/workbench/assets/'+id+'?revision='+revision,'DELETE'),context(id));assert.equal(deleted.status,200);
    const body=await (await list(request('/api/workbench/assets'))).json();assert.equal(body.items.some((item:{id:string})=>item.id===id),false);
    assert.equal((await get(request('/api/workbench/assets/'+id),context(id))).status,200);assert.deepEqual((await loadAssetForPublication(id)).buffer,png);
  });
});
