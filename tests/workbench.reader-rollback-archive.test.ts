import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {mkdir,writeFile,readFile,rm,realpath,lstat} from 'node:fs/promises';
import {join,resolve,dirname,basename} from 'node:path';
const python='python';
const rootBase=resolve('var'),prefix='reader-rollback-proof-',marker='.reader-rollback-proof',secret='SYNTHETIC_ARCHIVE_CONTENT_MUST_NOT_PRINT';
async function run(args:string[],input?:Uint8Array){return new Promise<{code:number;out:string;err:string}>((yes,no)=>{const child=spawn(python,['-I',...args],{windowsHide:true,stdio:['pipe','pipe','pipe']});let out='',err='';const timer=setTimeout(()=>{child.kill();no(new Error('fixture_timeout'));},15000);child.stdout.on('data',v=>out+=v);child.stderr.on('data',v=>err+=v);child.once('error',no);child.once('close',code=>{clearTimeout(timer);yes({code:code??1,out,err});});child.stdin.end(input);});}
const make=String.raw`import io,json,tarfile,hashlib,sys
root,kind=sys.argv[1:];config=json.dumps({'config':{'Env':['SYNTHETIC_ARCHIVE_CONTENT_MUST_NOT_PRINT']}}).encode();key=hashlib.sha256(config).hexdigest();layer=b'fixture-layer-payload';manifest=[{'Config':key+'.json','RepoTags':None,'Layers':['layer/layer.tar']}]
members=[(key+'.json',config),('layer/layer.tar',layer)]
if kind.startswith('oci-'):
 manifest=[{'Config':'blobs/sha256/'+key,'RepoTags':None,'Layers':['blobs/sha256/'+hashlib.sha256(layer).hexdigest()]}]
 members=[(manifest[0]['Config'],config),(manifest[0]['Layers'][0],layer)]
 image={'schemaVersion':2,'mediaType':'application/vnd.oci.image.manifest.v1+json','config':{'mediaType':'application/vnd.oci.image.config.v1+json','digest':'sha256:'+key,'size':len(config)},'layers':[{'mediaType':'application/vnd.oci.image.layer.v1.tar','digest':'sha256:'+hashlib.sha256(layer).hexdigest(),'size':len(layer)}]}
 if kind=='oci-wrong-layer':image['layers'][0]['size']+=1
 data=json.dumps(image).encode();imagekey=hashlib.sha256(data).hexdigest();members.append(('blobs/sha256/'+imagekey,data))
 descriptor={'mediaType':image['mediaType'],'digest':'sha256:'+imagekey,'size':len(data)}
 if kind=='oci-tagged':descriptor['annotations']={'io.containerd.image.name':'reader:latest'}
 index={'schemaVersion':2,'mediaType':'application/vnd.oci.image.index.v1+json','manifests':[descriptor]}
 if kind=='oci-multiple':index['manifests'].append(descriptor)
 members.extend([('index.json',json.dumps(index).encode()),('oci-layout',b'{"imageLayoutVersion":"1.0.0"}')])
 if kind=='oci-inert':
  legacy=b'opaque-legacy-layer-config';members.append(('blobs/sha256/'+hashlib.sha256(legacy).hexdigest(),legacy))
 if kind=='oci-extra-root':members.append(('extra-index.json',b'{}'))
 if kind=='oci-wrong-blob':members.append(('blobs/sha256/'+'0'*64,b'opaque-legacy-layer-config'))
if kind=='duplicate':members.append((key+'.json',config))
if kind=='traversal':members.append(('../outside',b'x'))
if kind=='oci':members.append(('index.json',b'{}'))
if kind=='repositories':members.append(('repositories',b'{"reader":{"latest":"layer"}}'))
if kind=='two':manifest.append(manifest[0])
members.append(('manifest.json',json.dumps(manifest).encode()))
with tarfile.open(root+'/original.tar','w') as archive:
 for name,data in members:
  entry=tarfile.TarInfo(name);entry.size=len(data);entry.mode=0o600;archive.addfile(entry,io.BytesIO(data))
 if kind=='link':
  entry=tarfile.TarInfo('link');entry.type=tarfile.SYMTYPE;entry.linkname='../outside';archive.addfile(entry)
print(json.dumps({'config':key,'layer':hashlib.sha256(layer).hexdigest()}))
`;
async function fixture(kind='ok'){await mkdir(rootBase,{recursive:true});const nonce=randomBytes(12).toString('hex'),root=join(rootBase,prefix+nonce);await mkdir(root,{mode:0o700});await writeFile(join(root,marker),nonce+'\n',{mode:0o600,flag:'wx'});const generated=await run(['-c',make,root,kind]);assert.equal(generated.code,0,generated.err);return {root,nonce,...JSON.parse(generated.out),async cleanup(){const actual=await realpath(root),tag=await lstat(join(actual,marker));assert.equal(dirname(actual).toLowerCase(),(await realpath(rootBase)).toLowerCase());assert.equal(basename(actual),prefix+nonce);assert.ok(tag.isFile()&&!tag.isSymbolicLink());assert.equal(await readFile(join(actual,marker),'utf8'),nonce+'\n');await rm(actual,{recursive:true,force:false});}};}
const cli=(args:string[],input?:Uint8Array)=>run(['scripts/reader-rollback-archive.py',...args],input);
test('archive default plan does not consume stdin or disclose paths or content',async()=>{const result=await cli([],Buffer.from(secret));assert.equal(result.code,0);const value=JSON.parse(result.out);assert.equal(value.mode,'plan');assert.equal(value.privateInputsRead,false);assert.equal(result.out.includes(secret),false);});
test('retag changes only manifest RepoTags and preserves opaque config and layers',async()=>{const f=await fixture();try{const original=await readFile(join(f.root,'original.tar'));const result=await cli(['--retag','--root='+f.root,'--expected-config='+f.config]);assert.equal(result.code,0,result.err);const proof=JSON.parse(result.out);assert.equal(proof.repoTag,'reader-rollback-proof:'+f.nonce);assert.equal(proof.originalConfigPreserved,true);assert.equal(proof.originalLayersPreserved,true);assert.equal(proof.otherMemberPayloadsPreserved,true);assert.equal(proof.layerHashes[0].sha256,f.layer);assert.equal(result.out.includes(secret),false);assert.deepEqual(await readFile(join(f.root,'original.tar')),original);const inspected=await cli(['--inspect-stream','--root='+f.root,'--expected-config='+f.config],await readFile(join(f.root,'retagged.tar')));assert.equal(inspected.code,0,inspected.err);assert.equal(JSON.parse(inspected.out).configSha256,f.config);assert.equal((await cli(['--retag','--root='+f.root,'--expected-config='+f.config])).code,1);}finally{await f.cleanup();}});
test('single untagged OCI image receives only unique root tag metadata with all blobs preserved',async()=>{for(const kind of ['oci-ok','oci-inert']){const f=await fixture(kind);try{const original=await readFile(join(f.root,'original.tar'));const result=await cli(['--retag','--root='+f.root,'--expected-config='+f.config]);assert.equal(result.code,0,result.err);const proof=JSON.parse(result.out);assert.deepEqual(proof.modifiedTagMetadata,['index.json','manifest.json']);assert.equal(proof.referencedBlobPayloadsPreserved,true);assert.equal(proof.originalLayersPreserved,true);assert.equal(proof.configSha256,f.config);assert.deepEqual(await readFile(join(f.root,'original.tar')),original);assert.equal(result.out.includes(secret),false);}finally{await f.cleanup();}}});
test('unsafe tar shapes and hidden tag layouts are rejected without published output',async()=>{for(const kind of ['duplicate','traversal','oci','oci-wrong-layer','oci-tagged','oci-multiple','oci-extra-root','oci-wrong-blob','repositories','two','link']){const f=await fixture(kind);try{const result=await cli(['--retag','--root='+f.root,'--expected-config='+f.config]);assert.equal(result.code,1,kind);assert.equal(result.err.includes(secret),false);await assert.rejects(readFile(join(f.root,'retagged.tar')),error=>(error as NodeJS.ErrnoException).code==='ENOENT');}finally{await f.cleanup();}}});
test('config replacement, missing terminator, extra options and unknown root fail closed',async()=>{const f=await fixture();try{assert.equal((await cli(['--retag','--root='+f.root,'--expected-config='+'0'.repeat(64)])).code,1);const source=await readFile(join(f.root,'original.tar'));await writeFile(join(f.root,'original.tar'),source.subarray(0,2050));assert.equal((await cli(['--retag','--root='+f.root,'--expected-config='+f.config])).code,1);assert.equal((await cli(['--retag','--root='+f.root,'--expected-config='+f.config,'--evil=x'])).code,1);assert.equal((await cli(['--retag','--root='+rootBase,'--expected-config='+f.config])).code,1);}finally{await f.cleanup();}});
