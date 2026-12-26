import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,readdir,realpath,lstat,rm,rmdir,unlink,link} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {statements} from '../src/lib/workbench/schema-sql.mjs';
import {createSourceSnapshotArtifact,listSourceSnapshotArtifacts,openSourceSnapshotArtifact,sourceSnapshotControlNodeIO,SourceSnapshotControlError,type SourceSnapshotControlTrusted,type SourceSnapshotControlIO} from '../src/lib/workbench/source-snapshot-control';
import {verifySourceSnapshotArchive} from '../src/lib/workbench/source-snapshot-archive';
import type {SourceSnapshotDatabase} from '../src/lib/workbench/source-snapshot';
import type {Actor} from '../src/lib/workbench/types';
import {setupOwner,createAgent,requireActor} from '../src/lib/workbench/auth';
import {GET,POST} from '../src/app/api/workbench/source-snapshots/route';

const owner:Actor={id:'control-fixture-owner',type:'owner',name:'Fixture Owner',scopes:['*']},agent:Actor={id:'control-fixture-agent',type:'agent',name:'Fixture Agent',scopes:['*']};
const secretMarker='PRIVATE_CONTROL_FIXTURE_CONTENT_NOT_FOR_SUMMARIES',fixtureMarker='source-snapshot-control-fixture-v1\n';
const hash=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const key='fixture-only-control-'+randomBytes(32).toString('hex');
function ciphertext(){const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',createHash('sha256').update(key).digest(),iv),body=Buffer.concat([cipher.update(JSON.stringify({apiKey:secretMarker})),cipher.final()]);return ['v1',iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),body.toString('base64url')].join('.');}
async function fixture<T>(run:(root:string)=>Promise<T>){const root=await realpath(await mkdtemp(join(tmpdir(),'reader-source-control-fixture-')));await writeFile(join(root,'.fixture'),fixtureMarker,{flag:'wx',mode:0o600});try{return await run(root);}finally{const checked=await realpath(root);assert.equal(dirname(checked).toLowerCase(),(await realpath(tmpdir())).toLowerCase());assert.ok(basename(checked).startsWith('reader-source-control-fixture-'));assert.equal((await lstat(checked)).isSymbolicLink(),false);assert.equal(await readFile(join(checked,'.fixture'),'utf8'),fixtureMarker);await rm(checked,{recursive:true,force:false});}}
async function initialize(db:PGlite){const sql=(await readFile('scripts/migrate.mjs','utf8')).match(/const sql = `([\s\S]*?)`;/);assert.ok(sql);await db.exec(sql[1]);await db.exec(statements.join(';\n'));}
const adapter=(db:PGlite):SourceSnapshotDatabase=>({transaction:callback=>db.transaction(tx=>callback({query:async(sql,params)=>({rows:(await tx.query(sql,params)).rows as Record<string,unknown>[]})}))});
async function makeAsset(db:PGlite,mediaRoot:string,bytes:Buffer,archived=false){const id='asset-'+randomUUID(),storageKey=randomUUID()+'.png',data={name:'fixture original',mime:'image/png',storageKey,size:bytes.length,sha256:hash(bytes)};await writeFile(join(mediaRoot,storageKey),bytes,{flag:'wx',mode:0o600});await db.query('INSERT INTO wb_records(id,kind,data,deleted_at) VALUES($1,$2,$3::jsonb,$4)',[id,'assets',JSON.stringify(data),archived?'2026-10-28T12:00:00Z':null]);return {id,storageKey,bytes};}
async function packageFrames(bytes:Uint8Array){const frames:Record<string,unknown>[]=[];let complete=false;async function* source(){for(let start=0;start<bytes.length;start+=71)yield bytes.subarray(start,start+71);}const summary=await verifySourceSnapshotArchive({masterKey:key,source:source(),sink:{async write(frame){frames.push(frame);},async complete(){complete=true;},async abort(){frames.length=0;}}});assert.equal(complete,true);return {frames,summary};}
function errorCode(expected:string){return (error:unknown)=>{assert.ok(error instanceof SourceSnapshotControlError);assert.equal(error.code,expected);assert.equal(String(error).includes(secretMarker),false);assert.equal(Object.hasOwn(error,'cause'),false);return true;};}
async function directories(root:string){const namespaces=(await readdir(root)).filter(name=>/^[a-f0-9]{64}$/.test(name));return (await Promise.all(namespaces.map(async name=>(await readdir(join(root,name))).map(entry=>join(root,name,entry))))).flat();}
async function pendingCount(root:string){const paths=await directories(root);return paths.filter(path=>basename(path).startsWith('.pending-')&&!paths.includes(join(dirname(path),'complete-'+basename(path).slice(9)+'.json'))).length;}

test('Owner control combines complete database, archived originals and encrypted authenticated private artifacts',async t=>fixture(async root=>{
  const db=new PGlite();await db.waitReady;await initialize(db);const mediaRoot=join(root,'media'),storeRoot=join(root,'snapshots');await mkdir(mediaRoot,{mode:0o700});
  const trusted:SourceSnapshotControlTrusted={database:adapter(db),mediaRoot,storeRoot,masterKey:key,workspaceNamespace:'direct-control-fixture'};
  try{
    await db.query('INSERT INTO wb_users(id,email,name,password_hash) VALUES($1,$2,$3,$4)',[owner.id,'control@example.invalid','Fixture',secretMarker]);
    await db.query('INSERT INTO wb_agents(id,name,token_hash,scopes) VALUES($1,$2,$3,$4::jsonb)',[agent.id,'Fixture Agent',secretMarker,JSON.stringify(['tasks:write'])]);
    await db.query('INSERT INTO wb_records(id,kind,data,revision,deleted_at) VALUES($1,$2,$3::jsonb,3,NOW())',['archived-project','projects',JSON.stringify({title:'Fixture private',body:secretMarker})]);
    for(let revision=1;revision<=3;revision++)await db.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id) VALUES($1,$2,$3::jsonb,$4)',['archived-project',revision,JSON.stringify({title:'History '+revision,body:secretMarker}),owner.id]);
    const encryptedValue=ciphertext();await db.query('INSERT INTO wb_record_secrets(record_id,encrypted,names) VALUES($1,$2,$3::jsonb)',['archived-project',encryptedValue,'["apiKey"]']);
    const current=await makeAsset(db,mediaRoot,Buffer.from('current original\0bytes')),archived=await makeAsset(db,mediaRoot,Buffer.from('archived original\n'),true);
    const unreferenced=randomUUID()+'.png';await writeFile(join(mediaRoot,unreferenced),Buffer.from('unreferenced original'),{flag:'wx',mode:0o600});
    let created:Awaited<ReturnType<typeof createSourceSnapshotArtifact>>,download:Buffer;

    await t.test('complete package and independent readback retain all private state without leaking it into summary',async()=>{
      created=await createSourceSnapshotArtifact(owner,{trusted});assert.equal(created.mode,'rehearsal');assert.equal(created.cutoverFrozen,false);assert.equal(created.database.tables,15);assert.equal(created.media.files,3);assert.equal(created.media.referenced,2);assert.equal(created.media.unreferenced,1);assert.equal(created.sourceMediaInitialized,false);
      assert.equal(JSON.stringify(created).includes(secretMarker),false);assert.equal(JSON.stringify(created).includes(encryptedValue),false);assert.equal(JSON.stringify(created).includes(key),false);assert.match(created.archive.cipherHash,/^[a-f0-9]{64}$/);
      const opened=await openSourceSnapshotArtifact(owner,created.id,{trusted});download=Buffer.from(await new Response(opened.body).arrayBuffer());assert.equal(hash(download),created.archive.cipherHash);assert.equal(download.includes(Buffer.from(secretMarker)),false);assert.equal(download.includes(Buffer.from(key)),false);
      const decoded=await packageFrames(download);assert.equal(decoded.summary.plaintextSha256,created.archive.plainHash);assert.equal(decoded.summary.frames,created.archive.frames);
      const schema=decoded.frames.find(frame=>frame.type==='database-schema') as {tables:{name:string;columns:{name:string}[]}[]};assert.ok(schema);
      const tableCells=(name:string)=>decoded.frames.filter(frame=>frame.type==='table-rows'&&frame.table===name).flatMap(frame=>frame.cells as (string|null)[][]);
      assert.equal(tableCells('wb_record_versions').length,3);assert.equal(tableCells('wb_users')[0][schema.tables.find(table=>table.name==='wb_users')!.columns.findIndex(column=>column.name==='password_hash')],secretMarker);
      const cipher=tableCells('wb_record_secrets')[0][1]!;assert.equal(cipher,encryptedValue);const [,iv,tag,body]=cipher.split('.'),decipher=createDecipheriv('aes-256-gcm',createHash('sha256').update(key).digest(),Buffer.from(iv,'base64url'));decipher.setAuthTag(Buffer.from(tag,'base64url'));assert.equal(JSON.parse(Buffer.concat([decipher.update(Buffer.from(body,'base64url')),decipher.final()]).toString()).apiKey,secretMarker);
      for(const item of [current,archived]){const chunks=decoded.frames.filter(frame=>frame.type==='media-chunk'&&frame.storageKey===item.storageKey);assert.deepEqual(Buffer.concat(chunks.map(frame=>Buffer.from(frame.base64 as string,'base64'))),item.bytes);}
      const archivedStart=decoded.frames.find(frame=>frame.type==='media-file'&&frame.storageKey===archived.storageKey)!;assert.deepEqual(archivedStart.archivedAssetIds,[archived.id]);
      const final=decoded.frames.at(-1)!;assert.equal(final.type,'archive-manifest');assert.equal((final.media as Record<string,unknown>).files,undefined);assert.equal(final.complete,true);assert.equal(await pendingCount(storeRoot),0);
      assert.deepEqual((await listSourceSnapshotArtifacts(owner,trusted)).map(item=>item.id),[created.id]);
    });

    await t.test('another owner, workspace or Agent cannot obtain the completed artifact',async()=>{
      await assert.rejects(openSourceSnapshotArtifact({...owner,id:'different-owner'},created.id,{trusted}),errorCode('source_snapshot_not_found'));
      await assert.rejects(openSourceSnapshotArtifact(owner,created.id,{trusted:{...trusted,workspaceNamespace:'different-workspace'}}),errorCode('source_snapshot_not_found'));
      for(const method of [()=>createSourceSnapshotArtifact(agent,{trusted}),()=>listSourceSnapshotArtifacts(agent,trusted),()=>openSourceSnapshotArtifact(agent,created.id,{trusted})])await assert.rejects(method,(error:unknown)=>(error as {code?:string}).code==='owner_required');
      await assert.rejects(openSourceSnapshotArtifact(owner,'../path',{trusted}),errorCode('source_snapshot_invalid_id'));
      await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:{...trusted,masterKey:''}}),errorCode('source_snapshot_key_required'));
    });

    await t.test('post-publication ciphertext or metadata tampering is rejected before download',async()=>{
      const directory=(await directories(storeRoot)).find(path=>basename(path)==='.pending-'+created.id)!;assert.ok(directory);const archive=join(directory,'archive.rwbs'),meta=join(directory,'metadata.json'),metadata=await readFile(meta);
      const tampered=Buffer.from(download);tampered[tampered.length-1]^=1;await writeFile(archive,tampered);await assert.rejects(openSourceSnapshotArtifact(owner,created.id,{trusted}),errorCode('source_snapshot_integrity_failed'));await writeFile(archive,download);
      const forged=JSON.parse(metadata.toString());forged.ownerId='different-owner';await writeFile(meta,JSON.stringify(forged));await assert.rejects(openSourceSnapshotArtifact(owner,created.id,{trusted}),errorCode('source_snapshot_integrity_failed'));await writeFile(meta,metadata);
      assert.equal((await listSourceSnapshotArtifacts(owner,trusted)).length,1);
    });

    await t.test('wrong readback key and changed final tag never publish and preserve prior completed artifact',async()=>{
      const wrong={...trusted,verifyArchive:((options)=>verifySourceSnapshotArchive({...options,masterKey:key+'wrong'})) as typeof verifySourceSnapshotArchive};await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:wrong}),errorCode('source_snapshot_integrity_failed'));
      let corrupted=false;const io:Partial<SourceSnapshotControlIO>={async open(path,flags,mode){const handle=await sourceSnapshotControlNodeIO.open(path,flags,mode);if(!path.endsWith('archive.rwbs'))return handle;return {...handle,async sync(){await handle.sync();if(!corrupted){corrupted=true;const stat=await handle.stat(),byte=Buffer.alloc(1);await handle.read(byte,0,1,Number(stat.size)-1);byte[0]^=1;await handle.write(byte,0,1,Number(stat.size)-1);await handle.sync();}}};}};
      await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:{...trusted,io}}),errorCode('source_snapshot_integrity_failed'));assert.equal(corrupted,true);assert.equal(await pendingCount(storeRoot),0);assert.deepEqual((await listSourceSnapshotArtifacts(owner,trusted)).map(item=>item.id),[created.id]);
      const opened=await openSourceSnapshotArtifact(owner,created.id,{trusted});assert.deepEqual(Buffer.from(await new Response(opened.body).arrayBuffer()),download);
    });

    await t.test('asynchronous cancellation and disk failure clean only this pending capture',async()=>{
      const controller=new AbortController();let writes=0;const cancelIO:Partial<SourceSnapshotControlIO>={async open(path,flags,mode){const handle=await sourceSnapshotControlNodeIO.open(path,flags,mode);return !path.endsWith('archive.rwbs')?handle:{...handle,async write(...args){const result=await handle.write(...args);if(++writes===5)controller.abort();return result;}};}};
      await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:{...trusted,io:cancelIO},signal:controller.signal}),errorCode('source_snapshot_cancelled'));
      const diskIO:Partial<SourceSnapshotControlIO>={async open(path,flags,mode){const handle=await sourceSnapshotControlNodeIO.open(path,flags,mode);return !path.endsWith('archive.rwbs')?handle:{...handle,async write(){throw Object.assign(new Error(secretMarker),{code:'ENOSPC'});}};}};
      await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:{...trusted,io:diskIO}}),errorCode('source_snapshot_integrity_failed'));assert.equal(await pendingCount(storeRoot),0);assert.deepEqual((await listSourceSnapshotArtifacts(owner,trusted)).map(item=>item.id),[created.id]);
    });

    await t.test('one active generation per workspace returns busy rather than duplicating output',async()=>{
      let release!:()=>void,entered!:()=>void;const gate=new Promise<void>(yes=>release=yes),ready=new Promise<void>(yes=>entered=yes);let first=true;
      const blocked:SourceSnapshotDatabase={transaction:callback=>trusted.database!.transaction(async tx=>callback({async query(sql,params){if(first){first=false;entered();await gate;}return tx.query(sql,params);}}))};
      const pending=createSourceSnapshotArtifact(owner,{trusted:{...trusted,database:blocked}});await ready;
      await assert.rejects(createSourceSnapshotArtifact(owner,{trusted}),errorCode('source_snapshot_busy'));release();await pending;assert.equal((await listSourceSnapshotArtifacts(owner,trusted)).length,2);
    });

    await t.test('single flight also protects first-time store initialization',async()=>{
      const firstStore=join(root,'first-store');let enter!:()=>void,release!:()=>void;const ready=new Promise<void>(yes=>enter=yes),gate=new Promise<void>(yes=>release=yes);
      const io:Partial<SourceSnapshotControlIO>={async mkdir(path,mode){if(path===firstStore){enter();await gate;}await sourceSnapshotControlNodeIO.mkdir(path,mode);}},firstTrusted={...trusted,storeRoot:firstStore,workspaceNamespace:'first-initialization',io};
      const pending=createSourceSnapshotArtifact(owner,{trusted:firstTrusted});await ready;await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:firstTrusted}),errorCode('source_snapshot_busy'));release();await pending;assert.equal((await listSourceSnapshotArtifacts(owner,firstTrusted)).length,1);
    });

    await t.test('store cannot be put in the media directory and custom absent media is not invented',async()=>{
      await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:{...trusted,storeRoot:join(mediaRoot,'must-not-create')}}),errorCode('source_snapshot_storage_unavailable'));assert.equal((await readdir(mediaRoot)).includes('must-not-create'),false);
      await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:{...trusted,mediaRoot:join(root,'absent')}}),errorCode('source_snapshot_media_failed'));assert.equal((await readdir(root)).includes('absent'),false);
    });

    await t.test('atomic completion links never replace a racing unknown file or empty directory',async()=>{
      for(const kind of ['file','directory']){
        let destination='';const io:Partial<SourceSnapshotControlIO>={async link(from,to){destination=to;if(kind==='file')await writeFile(to,'unknown fixture object',{flag:'wx',mode:0o600});else await mkdir(to,{mode:0o700});await sourceSnapshotControlNodeIO.link(from,to);}};
        await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:{...trusted,io}}),errorCode('source_snapshot_io'));assert.ok(destination);
        if(kind==='file'){assert.equal(await readFile(destination,'utf8'),'unknown fixture object');await unlink(destination);}else{assert.equal((await lstat(destination)).isDirectory(),true);await rmdir(destination);}
        assert.equal(await pendingCount(storeRoot),0);assert.equal((await listSourceSnapshotArtifacts(owner,trusted)).length,2);
      }
    });

    await t.test('published metadata pointer must be the exact same two-link inode as its inner metadata',async()=>{
      const paths=await directories(storeRoot),directory=paths.find(path=>basename(path)==='.pending-'+created.id)!,pointer=join(dirname(directory),'complete-'+created.id+'.json'),inner=join(directory,'metadata.json');
      const meta=await readFile(inner),pointerBefore=await lstat(pointer,{bigint:true}),innerBefore=await lstat(inner,{bigint:true});assert.equal(pointerBefore.ino,innerBefore.ino);assert.equal(pointerBefore.nlink,2n);
      await unlink(inner);await writeFile(inner,meta,{flag:'wx',mode:0o600});await assert.rejects(openSourceSnapshotArtifact(owner,created.id,{trusted}),errorCode('source_snapshot_integrity_failed'));await unlink(inner);await link(pointer,inner);
      const opened=await openSourceSnapshotArtifact(owner,created.id,{trusted});assert.deepEqual(Buffer.from(await new Response(opened.body).arrayBuffer()),download);
    });

    await t.test('cancellation after the atomic publication commit preserves the completed artifact',async()=>{
      const controller=new AbortController(),io:Partial<SourceSnapshotControlIO>={async link(from,to){await sourceSnapshotControlNodeIO.link(from,to);controller.abort();}};
      const summary=await createSourceSnapshotArtifact(owner,{trusted:{...trusted,io},signal:controller.signal});assert.equal(controller.signal.aborted,true);assert.ok((await listSourceSnapshotArtifacts(owner,trusted)).some(item=>item.id===summary.id));
      const opened=await openSourceSnapshotArtifact(owner,summary.id,{trusted});assert.equal(hash(new Uint8Array(await new Response(opened.body).arrayBuffer())),summary.archive.cipherHash);
    });

    await t.test('an uncertain post-link error cannot erase the published archive or its marker',async()=>{
      let id='';const io:Partial<SourceSnapshotControlIO>={async link(from,to){await sourceSnapshotControlNodeIO.link(from,to);id=basename(to).slice(9,-5);throw new Error(secretMarker);}};
      await assert.rejects(createSourceSnapshotArtifact(owner,{trusted:{...trusted,io}}),errorCode('source_snapshot_cleanup_failed'));assert.ok(id);const listed=await listSourceSnapshotArtifacts(owner,trusted);assert.ok(listed.some(item=>item.id===id));
      const opened=await openSourceSnapshotArtifact(owner,id,{trusted});await packageFrames(new Uint8Array(await new Response(opened.body).arrayBuffer()));
    });

    await t.test('aborted download closes its one active file handle and keeps completed output',async()=>{
      let openedCount=0,closedCount=0;const io:Partial<SourceSnapshotControlIO>={async open(path,flags,mode){openedCount++;const handle=await sourceSnapshotControlNodeIO.open(path,flags,mode);return {...handle,async close(){await new Promise(resolve=>setTimeout(resolve,5));await handle.close();closedCount++;}};}};
      const controller=new AbortController(),opened=await openSourceSnapshotArtifact(owner,created.id,{trusted:{...trusted,io},signal:controller.signal});assert.equal(openedCount-closedCount,1);controller.abort();await opened.body.cancel();assert.equal(openedCount,closedCount);
      assert.ok((await listSourceSnapshotArtifacts(owner,trusted)).some(item=>item.id===created.id));
    });
  }finally{await db.close();}
}));

test('empty managed media initialization requires an explicit trusted capability and a zero-asset snapshot',async()=>fixture(async root=>{
  const db=new PGlite();await db.waitReady;await initialize(db);const trusted:SourceSnapshotControlTrusted={database:adapter(db),mediaRoot:join(root,'empty-media'),storeRoot:join(root,'store'),masterKey:key,workspaceNamespace:'empty-managed-fixture'};
  try{await assert.rejects(createSourceSnapshotArtifact(owner,{trusted}),errorCode('source_snapshot_media_failed'));const summary=await createSourceSnapshotArtifact(owner,{trusted:{...trusted,allowInitializeEmptyMediaRoot:true}});assert.equal(summary.sourceMediaInitialized,true);assert.equal(summary.media.files,0);assert.equal(summary.media.bytes,0);assert.equal((await lstat(trusted.mediaRoot!)).isDirectory(),true);}finally{await db.close();}
}));

test('asset metadata pagination includes every row and archived original beyond the first 256 records',async()=>fixture(async root=>{
  const db=new PGlite();await db.waitReady;await initialize(db);const mediaRoot=join(root,'media');await mkdir(mediaRoot,{mode:0o700});const trusted:SourceSnapshotControlTrusted={database:adapter(db),storeRoot:join(root,'store'),mediaRoot,masterKey:key,workspaceNamespace:'paged-assets'};
  try{let archivedId='';for(let index=0;index<257;index++){const asset=await makeAsset(db,mediaRoot,Buffer.from('original '+index),index===256);if(index===256)archivedId=asset.id;}
    const summary=await createSourceSnapshotArtifact(owner,{trusted});assert.equal(summary.media.files,257);assert.equal(summary.media.referenced,257);assert.equal(summary.media.unreferenced,0);
    const opened=await openSourceSnapshotArtifact(owner,summary.id,{trusted}),decoded=await packageFrames(new Uint8Array(await new Response(opened.body).arrayBuffer()));const starts=decoded.frames.filter(frame=>frame.type==='media-file');assert.equal(starts.length,257);assert.ok(starts.some(frame=>(frame.archivedAssetIds as string[]).includes(archivedId)));
  }finally{await db.close();}
}));

test('clean build-time import and anonymous handlers require no ambient DB, master or filesystem setup',async()=>fixture(async root=>{
  const working=process.cwd(),environment:NodeJS.ProcessEnv={NODE_ENV:'production'};for(const name of ['PATH','SYSTEMROOT','WINDIR','TEMP','TMP','COMSPEC','PATHEXT','USERPROFILE','HOME','HOMEDRIVE','HOMEPATH','APPDATA','LOCALAPPDATA','SYSTEMDRIVE','PROGRAMDATA','ALLUSERSPROFILE'])if(process.env[name])environment[name]=process.env[name];
  environment.TSX_TSCONFIG_PATH=join(working,'tsconfig.json');
  const code=["import {readdir} from 'node:fs/promises';","const before=await readdir(process.cwd());",'await import('+JSON.stringify(pathToFileURL(join(working,'src/lib/workbench/source-snapshot-control.ts')).href)+');','const route=await import('+JSON.stringify(pathToFileURL(join(working,'src/app/api/workbench/source-snapshots/route.ts')).href)+');',"const url='http://127.0.0.1:4198/api/workbench/source-snapshots';","const get=await route.GET(new Request(url));","const post=await route.POST(new Request(url,{method:'POST',headers:{origin:'http://127.0.0.1:4198','content-type':'application/json'},body:'{}'}));","const unrelated=await route.GET(new Request(url,{headers:{cookie:'other_reader_wb_session=value'}}));","const suffix=await route.GET(new Request(url,{headers:{cookie:'reader_wb_session_extra=value'}}));","console.log(JSON.stringify({statuses:[get.status,post.status,unrelated.status,suffix.status],databaseOpened:!!globalThis.readerEmbedded||!!globalThis.readerPool,before,after:await readdir(process.cwd())}));"].join('\n');
  const output=execFileSync(process.execPath,['--import',pathToFileURL(join(working,'node_modules/tsx/dist/loader.mjs')).href,'--input-type=module','-e',code],{cwd:root,env:environment,encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:100000});const result=JSON.parse(output.trim());assert.deepEqual(result.statuses,[401,401,401,401]);assert.equal(result.databaseOpened,false);assert.deepEqual(result.after,result.before);
}));

test('actual HTTP handlers enforce Owner, Origin and strict body while streaming only encrypted authenticated downloads',async t=>fixture(async root=>{
  const names=['LOCAL_PGLITE_PATH','WB_MEDIA_DIR','WB_SOURCE_SNAPSHOT_DIR','WB_MASTER_KEY','APP_URL','NODE_ENV'] as const,previous=new Map(names.map(name=>[name,process.env[name]]));
  const state=globalThis as unknown as {readerEmbedded?:Promise<PGlite>},embeddedForTest=()=>state.readerEmbedded;assert.equal(embeddedForTest(),undefined);
  const origin='http://127.0.0.1:4198',media=join(root,'media');await mkdir(media,{mode:0o700});Object.assign(process.env,{LOCAL_PGLITE_PATH:join(root,'database'),WB_MEDIA_DIR:media,WB_SOURCE_SNAPSHOT_DIR:join(root,'store'),WB_MASTER_KEY:key,APP_URL:origin,NODE_ENV:'test'});
  let cookie='',fixtureAgentToken='';const request=(method='GET',body?:string,headers:Record<string,string>={},query='')=>new Request(origin+'/api/workbench/source-snapshots'+query,{method,headers:{...(cookie?{cookie}:{}),origin,'content-type':'application/json',...headers},...(body===undefined?{}:{body})});
  try{
    await t.test('anonymous and Agent requests cannot inspect snapshots or start export',async()=>{
      for(const result of [await GET(request()),await POST(request('POST','{}'))])assert.equal(result.status,401);
      const setup=await setupOwner(new Request(origin+'/api/workbench/auth/setup',{method:'POST',headers:{origin}}),{email:'snapshot-http@example.invalid',password:'Fixture source snapshot owner!2026',name:'Snapshot HTTP'});cookie=setup.cookie.split(';')[0];const actor=await requireActor(request());
      const fixtureAgent=await createAgent(actor,{name:'Snapshot forbidden Agent',scopes:['articles:read']});fixtureAgentToken=fixtureAgent.token;
      for(const result of [await GET(request('GET',undefined,{authorization:'Bearer '+fixtureAgent.token})),await POST(request('POST','{}',{authorization:'Bearer '+fixtureAgent.token}))])assert.equal(result.status,403);
    });
    const db=await embeddedForTest()!;const reader=(await readFile('scripts/migrate.mjs','utf8')).match(/const sql = `([\s\S]*?)`;/);assert.ok(reader);await db.exec(reader[1]);
    await t.test('Origin and arbitrary server configuration are rejected before capture',async()=>{
      assert.equal((await POST(request('POST','{}',{origin:'https://untrusted.example.invalid'}))).status,403);
      for(const body of ['{"storeRoot":"/tmp/other"}','{"masterKey":"untrusted"}','{"sql":"SELECT 1"}','[]','null'])assert.equal((await POST(request('POST',body))).status,400);
      assert.equal((await POST(request('POST',' '.repeat(1025)+'{}'))).status,413);
      assert.equal((await GET(request('GET',undefined,{},'?path=/tmp/other'))).status,400);
      assert.equal((await GET(request('GET',undefined,{},'?id=x&id=y'))).status,400);
    });
    await t.test('created response/list are safe and download has private attachment boundaries',async()=>{
      const result=await POST(request('POST','{}'));assert.equal(result.status,201);const body=await result.json(),summary=body.item;assert.equal(summary.mode,'rehearsal');assert.equal(summary.cutoverFrozen,false);assert.equal(JSON.stringify(body).includes(key),false);assert.equal(JSON.stringify(body).includes('password_hash'),false);assert.equal(JSON.stringify(body).includes('schemaObjects'),false);
      const listed=await GET(request());assert.equal(listed.status,200);assert.deepEqual((await listed.json()).items.map((item:{id:string})=>item.id),[summary.id]);
      const download=await GET(request('GET',undefined,{},'?id='+summary.id));assert.equal(download.status,200);assert.match(download.headers.get('content-disposition')||'',/^attachment;/);assert.match(download.headers.get('cache-control')||'',/private.*no-store/);assert.equal(download.headers.get('x-content-type-options'),'nosniff');assert.equal(download.headers.get('referrer-policy'),'no-referrer');const bytes=Buffer.from(await download.arrayBuffer());assert.equal(hash(bytes),summary.archive.cipherHash);await packageFrames(bytes);
    });
    await t.test('missing deployment key returns fixed 503 only to Owner and no details',async()=>{delete process.env.WB_MASTER_KEY;assert.equal((await GET(request('GET',undefined,{authorization:'Bearer '+fixtureAgentToken}))).status,403);assert.equal((await POST(request('POST','{}',{authorization:'Bearer '+fixtureAgentToken}))).status,403);const result=await POST(request('POST','{}'));assert.equal(result.status,503);const body=await result.json();assert.equal(body.code,'source_snapshot_key_required');assert.equal(JSON.stringify(body).includes(root),false);process.env.WB_MASTER_KEY=key;});
  }finally{const embedded=embeddedForTest();if(embedded)await (await embedded).close();delete state.readerEmbedded;for(const name of names){const value=previous.get(name);if(value===undefined)Reflect.deleteProperty(process.env,name);else Object.assign(process.env,{[name]:value});}}
}));
