import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,realpath,lstat,readdir,rm,rmdir,symlink,link,unlink,rename} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {constants} from 'node:fs';
import {collectSourceSnapshotMedia,SourceSnapshotMediaError,sourceSnapshotNodeMediaIO,type SourceSnapshotMediaAsset,type SourceSnapshotMediaFileStart,type SourceSnapshotMediaIO,type SourceSnapshotMediaSink} from '../src/lib/workbench/source-snapshot-media';

const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const fixtureMarker='source-snapshot-media-fixture-v1\n';
async function fixture<T>(run:(root:string,outer:string)=>Promise<T>){
  const outer=await realpath(await mkdtemp(join(tmpdir(),'reader-source-media-fixture-'))),marker=join(outer,'.source-media-fixture');
  await writeFile(marker,fixtureMarker,{flag:'wx',mode:0o600});await mkdir(join(outer,'media'),{mode:0o700});const root=await realpath(join(outer,'media'));
  try{return await run(root,outer);}finally{
    const checked=await realpath(outer),temporary=await realpath(tmpdir());
    assert.equal(dirname(checked).toLowerCase(),temporary.toLowerCase());assert.ok(basename(checked).startsWith('reader-source-media-fixture-'));assert.equal((await lstat(outer)).isSymbolicLink(),false);assert.equal(await readFile(marker,'utf8'),fixtureMarker);
    await rm(checked,{recursive:true,force:false});
  }
}
async function original(root:string,bytes:Buffer,options:{archived?:boolean;key?:string;id?:string}={}):Promise<SourceSnapshotMediaAsset>{
  const storageKey=options.key||randomUUID()+'.png',id=options.id||'asset-'+randomUUID();await writeFile(join(root,storageKey),bytes,{flag:'wx',mode:0o600});
  return {id,storageKey,size:bytes.length,sha256:digest(bytes),...(options.archived?{archived:true}:{})};
}
type SinkHooks={chunk?:(bytes:Uint8Array)=>Promise<void>;start?:(file:SourceSnapshotMediaFileStart)=>Promise<void>;finish?:()=>Promise<void>;receipt?:{size:number;sha256:string};abort?:()=>Promise<void>};
function memorySink(hooks:SinkHooks={}){
  const state={starts:[] as SourceSnapshotMediaFileStart[],files:new Map<string,Buffer>(),chunks:0,aborts:0};let active:SourceSnapshotMediaFileStart|undefined,parts:Buffer[]=[];
  const sink:SourceSnapshotMediaSink={
    async startFile(file){active=file;parts=[];state.starts.push(file);await hooks.start?.(file);},
    async writeChunk(bytes){assert.ok(active);state.chunks++;parts.push(Buffer.from(bytes));await hooks.chunk?.(bytes);},
    async finishFile(){assert.ok(active);const bytes=Buffer.concat(parts);state.files.set(active.storageKey,bytes);active=undefined;parts=[];await hooks.finish?.();return hooks.receipt||{size:bytes.length,sha256:digest(bytes)};},
    async abortCapture(){state.aborts++;active=undefined;parts=[];state.files.clear();await hooks.abort?.();},
  };
  return {sink,state};
}
async function failure(action:()=>Promise<unknown>,code:string,privateText='private fixture payload'){
  await assert.rejects(action,(error:unknown)=>{assert.ok(error instanceof SourceSnapshotMediaError);assert.equal(error.code,code);assert.equal(error.message.includes(privateText),false);assert.equal(Object.hasOwn(error,'cause'),false);return true;});
}

test('media snapshot preserves active, archived, shared references and unreferenced original bytes in bounded chunks',async()=>fixture(async root=>{
  const bytes=Buffer.concat([Buffer.from([0,255,13,10,128]),Buffer.alloc(133_333,91)]),active=await original(root,bytes),archived=await original(root,Buffer.from('archived original\n','utf8'),{archived:true});
  const alias={...active,id:'asset-'+randomUUID(),archived:true},orphan=await original(root,Buffer.from('unlinked raw original'));
  const before=await Promise.all((await readdir(root)).sort().map(async key=>[key,digest(await readFile(join(root,key)))]));
  const {sink,state}=memorySink();const result=await collectSourceSnapshotMedia({approvedRoot:root,assets:[archived,alias,active],sink,limits:{chunkBytes:4096}});
  assert.equal(result.complete,true);assert.equal(result.cutoverFrozen,false);assert.equal(result.consistency,'asset-snapshot-and-stable-directory-inventory');assert.equal(result.integrity,'source-and-sink-receipt');
  assert.equal(result.assetReferences,3);assert.equal(result.archivedAssetReferences,2);assert.equal(result.fileCount,3);assert.equal(result.referencedFiles,2);assert.equal(result.unreferencedFiles,1);assert.equal(state.aborts,0);assert.ok(state.chunks>30);
  assert.deepEqual(state.files.get(active.storageKey),bytes);assert.deepEqual(state.files.get(archived.storageKey),Buffer.from('archived original\n'));
  const shared=result.files.find(file=>file.storageKey===active.storageKey)!;assert.deepEqual(shared.assetIds,[active.id,alias.id].sort());assert.deepEqual(shared.archivedAssetIds,[alias.id]);assert.equal(shared.copyReceiptVerified,true);
  const unreferenced=result.files.find(file=>file.storageKey===orphan.storageKey)!;assert.equal(unreferenced.association,'unreferenced');assert.equal(unreferenced.requiresReview,true);assert.deepEqual(unreferenced.assetIds,[]);assert.deepEqual(state.files.get(orphan.storageKey),Buffer.from('unlinked raw original'));
  const after=await Promise.all((await readdir(root)).sort().map(async key=>[key,digest(await readFile(join(root,key)))]));assert.deepEqual(after,before);
  const second=await collectSourceSnapshotMedia({approvedRoot:root,assets:[active,alias,archived],sink:memorySink().sink});assert.equal(second.inventorySha256,result.inventorySha256);
}));

test('missing originals, conflicting metadata, malformed keys and source checksum/length mismatches never become complete',async(t)=>fixture(async root=>{
  const data=Buffer.from('private fixture payload'),asset=await original(root,data);
  await t.test('missing referenced file',async()=>{const {sink,state}=memorySink();await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[{...asset,storageKey:randomUUID()+'.png'}],sink}),'media_file_missing');assert.equal(state.aborts,1);assert.equal(state.starts.length,0);});
  await t.test('one storage key cannot have contradictory metadata',async()=>{const {sink,state}=memorySink();await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset,{...asset,id:'asset-'+randomUUID(),sha256:'a'.repeat(64)}],sink}),'media_metadata_collision');assert.equal(state.starts.length,0);assert.equal(state.aborts,1);});
  await t.test('duplicate record IDs and invalid runtime fields are rejected',async()=>{for(const bad of [{...asset,storageKey:'../../private fixture payload'},{...asset,id:'outside-id'},{...asset,sha256:'A'.repeat(64)},{...asset,size:-1}])await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[bad],sink:memorySink().sink}),'media_invalid_metadata');await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset,asset],sink:memorySink().sink}),'media_metadata_collision');});
  await t.test('source bytes must agree with saved metadata',async()=>{for(const bad of [{...asset,size:asset.size+1},{...asset,sha256:'0'.repeat(64)}]){const {sink,state}=memorySink();await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[bad],sink}),'media_integrity_failed');assert.equal(state.aborts,1);assert.equal(state.files.size,0);}});
  assert.deepEqual(await readFile(join(root,asset.storageKey)),data);
}));

test('explicit canonical root and a flat UUID-file inventory are required without creating or deleting source entries',async(t)=>fixture(async(root,outer)=>{
  await failure(()=>collectSourceSnapshotMedia({approvedRoot:'relative-media',assets:[],sink:memorySink().sink}),'media_invalid_root');
  await failure(()=>collectSourceSnapshotMedia({approvedRoot:join(outer,'absent'),assets:[],sink:memorySink().sink}),'media_invalid_root');
  await t.test('unexpected file is not silently copied or discarded',async()=>{const file=join(root,'private fixture payload.txt');await writeFile(file,'unexpected');const {sink,state}=memorySink();await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[],sink}),'media_unknown_entry');assert.equal(await readFile(file,'utf8'),'unexpected');assert.equal(state.starts.length,0);await unlink(file);});
  await t.test('nested entries are never traversed',async()=>{const directory=join(root,randomUUID()+'.png');await mkdir(directory);await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[],sink:memorySink().sink}),'media_invalid_file');await rmdir(directory);});
  const empty=await collectSourceSnapshotMedia({approvedRoot:root,assets:[],sink:memorySink().sink});assert.equal(empty.fileCount,0);assert.equal(empty.totalBytes,0);
}));

test('hard links and available native symlinks cannot include an outside file',async(t)=>fixture(async(root,outer)=>{
  const outside=join(outer,'outside-original'),data=Buffer.from('outside fixture only');await writeFile(outside,data);
  const hard=join(root,randomUUID()+'.png');await link(outside,hard);
  await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[],sink:memorySink().sink}),'media_invalid_file');await unlink(hard);
  await t.test('native file and root symlinks',async(t)=>{
    const file=join(root,randomUUID()+'.png'),linkedRoot=join(outer,'linked-media');
    try{await symlink(outside,file,'file');await symlink(root,linkedRoot,process.platform==='win32'?'junction':'dir');}
    catch(error){if(['EPERM','ENOTSUP','EACCES'].includes((error as NodeJS.ErrnoException).code||'')){t.skip('Host does not permit fixture symlinks');return;}throw error;}
    await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[],sink:memorySink().sink}),'media_invalid_file');
    await failure(()=>collectSourceSnapshotMedia({approvedRoot:linkedRoot,assets:[],sink:memorySink().sink}),'media_invalid_root');
  });
  assert.deepEqual(await readFile(outside),data);
}));

test('reader identity checks reject a symlink before opening and a changed opened file before emitting bytes',async()=>fixture(async root=>{
  const asset=await original(root,Buffer.from('original')),other=await original(root,Buffer.from('other'));
  let opened=0;const linkIO:Partial<SourceSnapshotMediaIO>={async lstat(path){const stat=await sourceSnapshotNodeMediaIO.lstat(path);return path===join(root,asset.storageKey)?Object.assign(Object.create(stat),{isSymbolicLink:()=>true}):stat;},async open(path,flags){opened++;return sourceSnapshotNodeMediaIO.open(path,flags);}};
  await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset],sink:memorySink().sink,io:linkIO}),'media_invalid_file');assert.equal(opened,0);
  let closed=0;const {sink,state}=memorySink(),changedIO:Partial<SourceSnapshotMediaIO>={async open(path,flags){assert.equal(flags,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));const handle=await sourceSnapshotNodeMediaIO.open(path,flags);return {...handle,stat:()=>sourceSnapshotNodeMediaIO.lstat(join(root,path===join(root,asset.storageKey)?other.storageKey:asset.storageKey)),async close(){closed++;await handle.close();}};}};
  await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset,other],sink,io:changedIO}),'media_directory_changed');assert.equal(closed,1);assert.equal(state.starts.length,0);assert.equal(state.aborts,1);
}));

test('concurrent UUID upload, deletion and replacement refuse completion while preserving source files',async(t)=>{
  await t.test('a new uncommitted UUID is visible as a changed inventory and remains on disk',async()=>fixture(async root=>{const asset=await original(root,Buffer.alloc(250,1)),newKey=randomUUID()+'.png';let added=false;const {sink,state}=memorySink({async chunk(){if(!added){added=true;await writeFile(join(root,newKey),Buffer.from('new upload'),{flag:'wx'});}}});await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset],sink,limits:{chunkBytes:31}}),'media_directory_changed');assert.equal(await readFile(join(root,newKey),'utf8'),'new upload');assert.deepEqual(await readFile(join(root,asset.storageKey)),Buffer.alloc(250,1));assert.equal(state.aborts,1);assert.equal(state.files.size,0);}));
  await t.test('deleted initial inventory entry',async()=>fixture(async root=>{const first=await original(root,Buffer.from('first'),{key:'00000000-0000-4000-8000-000000000001.png'}),later=await original(root,Buffer.from('later'),{key:'ffffffff-ffff-4fff-8fff-ffffffffffff.png'});let done=false;const {sink,state}=memorySink({async chunk(){if(!done){done=true;await unlink(join(root,later.storageKey));}}});await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[first,later],sink}),'media_directory_changed');assert.deepEqual(await readFile(join(root,first.storageKey)),Buffer.from('first'));assert.equal(state.files.size,0);}));
  await t.test('same-name replacement after copy is detected',async()=>fixture(async root=>{const asset=await original(root,Buffer.from('original'));let done=false;const {sink,state}=memorySink({async finish(){if(!done){done=true;const replacement=join(root,randomUUID()+'.png');await writeFile(replacement,Buffer.from('original'));await rename(replacement,join(root,asset.storageKey));}}});await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset],sink}),'media_directory_changed');assert.equal(state.aborts,1);assert.equal(state.files.size,0);assert.equal(await readFile(join(root,asset.storageKey),'utf8'),'original');}));
});

test('independent sink receipts catch a wrong size or checksum rather than trusting source hashing alone',async()=>fixture(async root=>{
  const asset=await original(root,Buffer.from('actual copied bytes'));
  for(const receipt of [{size:asset.size+1,sha256:asset.sha256},{size:asset.size,sha256:'f'.repeat(64)}]){const {sink,state}=memorySink({receipt});await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset],sink}),'media_sink_integrity_failed');assert.equal(state.aborts,1);assert.equal(state.files.size,0);}
}));

test('cancellation, source I/O and sink disk failures close handles and sanitize errors',async(t)=>fixture(async root=>{
  const asset=await original(root,Buffer.alloc(500,3)),spy={opened:0,closed:0};
  const io:Partial<SourceSnapshotMediaIO>={async open(path,flags){spy.opened++;const handle=await sourceSnapshotNodeMediaIO.open(path,flags);return {...handle,async close(){spy.closed++;await handle.close();}};}};
  await t.test('cancel during a chunk',async()=>{const abort=new AbortController(),{sink,state}=memorySink({async chunk(){abort.abort(new Error('private fixture payload'));}});await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset],sink,io,signal:abort.signal,limits:{chunkBytes:100}}),'media_cancelled');assert.equal(state.aborts,1);assert.equal(state.files.size,0);assert.equal(spy.opened,spy.closed);});
  await t.test('reader failure',async()=>{const fault:Partial<SourceSnapshotMediaIO>={async open(path,flags){spy.opened++;const handle=await sourceSnapshotNodeMediaIO.open(path,flags);return {...handle,async read(){throw new Error('private fixture payload');},async close(){spy.closed++;await handle.close();}};}};const {sink,state}=memorySink();await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset],sink,io:fault}),'media_io_failed');assert.equal(state.aborts,1);assert.equal(spy.opened,spy.closed);});
  await t.test('sink disk failure',async()=>{const {sink,state}=memorySink({async chunk(){throw Object.assign(new Error('private fixture payload'),{code:'ENOSPC'});}});await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset],sink,io}),'media_sink_failed');assert.equal(state.aborts,1);assert.equal(spy.opened,spy.closed);});
  await t.test('failed pending-output cleanup remains an explicit failure',async()=>{const {sink}=memorySink({async chunk(){throw new Error('private fixture payload');},async abort(){throw new Error('private fixture payload');}});await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[asset],sink,io}),'media_cleanup_failed');assert.equal(spy.opened,spy.closed);});
  assert.deepEqual(await readFile(join(root,asset.storageKey)),Buffer.alloc(500,3));
}));

test('limits and pre-aborted capture never silently truncate a media package',async()=>fixture(async root=>{
  const first=await original(root,Buffer.alloc(20,1)),second=await original(root,Buffer.alloc(21,2));
  for(const limits of [{maxFiles:1},{maxTotalBytes:40},{maxFileBytes:20},{maxAssetReferences:1}]){const {sink,state}=memorySink();await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[first,second],sink,limits}),'media_limit_exceeded');assert.equal(state.starts.length,0);assert.equal(state.aborts,1);}
  for(const limits of [{chunkBytes:0},{maxFileBytes:Infinity},{maxTotalBytes:9*1024*1024*1024},{unknown:1}])await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[first],sink:memorySink().sink,limits}),'media_invalid_options');
  const abort=new AbortController();abort.abort();const {sink,state}=memorySink();await failure(()=>collectSourceSnapshotMedia({approvedRoot:root,assets:[first],sink,signal:abort.signal}),'media_cancelled');assert.equal(state.starts.length,0);assert.equal(state.aborts,1);
}));

test('validated metadata and file metadata passed to the sink cannot be changed by later caller mutations',async()=>fixture(async root=>{
  const asset=await original(root,Buffer.from('immutable expected bytes')),assets=[asset];const {sink}=memorySink({async start(file){file.assetIds.length=0;file.size=999;assets.push({...asset,id:'asset-'+randomUUID(),archived:true});}});
  const result=await collectSourceSnapshotMedia({approvedRoot:root,assets,sink});assert.equal(result.assetReferences,1);assert.equal(result.archivedAssetReferences,0);assert.deepEqual(result.files[0].assetIds,[asset.id]);assert.equal(result.files[0].size,asset.size);
}));
