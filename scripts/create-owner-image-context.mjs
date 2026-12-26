/** Prepare an independently pinned Owner public-key image context.
 * No private key, production data, service or environment file is accessed. */
import {createHash,createPublicKey,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,readFile,readdir,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';

const HASH=/^[a-f0-9]{64}$/;
const SPKI_PREFIX=Buffer.from('302a300506032b6570032100','hex');
const LIMIT=256*1024*1024,COUNT=10000;
const rootFiles=new Set(['Dockerfile','.dockerignore','package.json','package-lock.json','next.config.ts','next-env.d.ts','tsconfig.json','tsconfig.private-release.json']);
const fixed=new Set(['docs/sources.json','docs/scheduler-meta.json','docs/SCHEDULER_TASK_ID.txt',
 'data/health/hermes-reader-2026-10-28.snapshot.json','data/legacy/studio-public-seed.json','data/legacy/x-workbench-data.json',
 'data/reader/reader-business-baseline.json','config/release-trust/.keep','config/release-trust/README.md']);
const sha=value=>createHash('sha256').update(value).digest('hex');
function fail(){throw new Error('Owner image context refused.');}
function check(value){if(!value)fail();}
function stamp(s){return [s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeMs,s.ctimeMs].join(':');}
function absolute(value){check(typeof value==='string'&&value.length>0&&isAbsolute(value)&&resolve(value)===value&&!/[\x00-\x1f]/.test(value));return value;}
function name(value){
 check(typeof value==='string'&&value.length>0&&value.length<=2000&&!/[\x00-\x1f:]/.test(value));
 const p=value.replaceAll('\\','/');check(!p.startsWith('/')&&p.split('/').every(x=>x&&x!=='.'&&x!=='..'));
 check(!p.split('/').some(x=>/^(?:\.env.*|\.git|node_modules|var|qa|tests|test-results|__pycache__|\.next.*|\.cache)$/i.test(x)));
 check(!/\.(?:pyc|tsbuildinfo|log|pem|key|p12|pfx|sqlite|db|zip|tar|tgz|gz|dump|rwbfp)$/i.test(p));
 check(rootFiles.has(p)||fixed.has(p)||p.startsWith('src/')||p.startsWith('public/')||/^scripts\/[A-Za-z0-9_.-]+\.(?:mjs|ts|sh)$/.test(p)||p==='scripts/reader-host-status-client.cjs');
 return p;
}
async function directory(path){
 absolute(path);const stat=await lstat(path);check(stat.isDirectory()&&!stat.isSymbolicLink()&&await realpath(path)===path);return stat;
}
async function safeRead(path,limit,{allowEmpty=false}={}){
 absolute(path);const parent=dirname(path);await directory(parent);const before=await lstat(path);
 check(before.isFile()&&!before.isSymbolicLink()&&before.nlink===1&&(allowEmpty||before.size>0)&&before.size<=limit&&await realpath(path)===path);
 const fd=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
 try{const opened=await fd.stat();check(stamp(opened)===stamp(before));const bytes=await fd.readFile(),after=await fd.stat(),linked=await lstat(path);check(bytes.length===before.size&&stamp(after)===stamp(before)&&stamp(linked)===stamp(before));return bytes;}
 finally{await fd.close();}
}
async function list(root){
 const out=[];async function walk(path){for(const item of await readdir(path,{withFileTypes:true})){
  const full=join(path,item.name),stat=await lstat(full);check(!stat.isSymbolicLink());
  if(stat.isDirectory())await walk(full);else{check(stat.isFile());out.push(name(relative(root,full)));check(out.length<=COUNT);}
 }}await walk(root);return out.sort();
}
/** Validates a public key only; DER private keys and PEM are not accepted. */
export function validateOwnerPublicKey(bytes,expectedSha256){
 check(Buffer.isBuffer(bytes)&&bytes.length===44&&bytes.subarray(0,12).equals(SPKI_PREFIX)&&typeof expectedSha256==='string'&&HASH.test(expectedSha256)&&sha(bytes)===expectedSha256);
 let key;try{key=createPublicKey({key:bytes,format:'der',type:'spki'});}catch{fail();}
 check(key.type==='public'&&key.asymmetricKeyType==='ed25519'&&Buffer.from(key.export({type:'spki',format:'der'})).equals(bytes));
 return {ownerSha256:expectedSha256,ownerBytes:44};
}
function sourceManifest(raw){
 let value;try{value=JSON.parse(raw.toString('utf8').replace(/^\uFEFF/,''));}catch{fail();}
 check(value&&typeof value==='object'&&!Array.isArray(value)&&value.format==='reader-workbench-local-snapshot/1'&&Array.isArray(value.files)&&value.files.length>0&&value.files.length<=COUNT);
 const seen=new Set(),rows=value.files.map(row=>{check(row&&typeof row==='object'&&!Array.isArray(row)&&typeof row.sha256==='string'&&/^[A-Fa-f0-9]{64}$/.test(row.sha256));const path=name(row.path),fold=path.toLowerCase();check(!seen.has(fold));seen.add(fold);return {path,sha256:row.sha256.toLowerCase()};});
 check(rows.some(row=>row.path==='Dockerfile')&&rows.some(row=>row.path==='package-lock.json')&&rows.some(row=>row.path==='tsconfig.private-release.json'));
 check(!seen.has('config/release-trust/owner.spki')&&!seen.has('config/release-trust/owner.sha256'));
 return rows.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
}
async function writeNew(path,bytes,mode=0o644){const fd=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW||0),mode);try{await fd.writeFile(bytes);await fd.sync();}finally{await fd.close();}}
async function ensureParent(root,path){const dir=dirname(path),rel=relative(root,dir);check(!rel.startsWith('..')&&!isAbsolute(rel));if(rel)await mkdir(dir,{recursive:true,mode:0o755});}
/** Output must be a new directory, distinct from source; partial output is retained. */
export async function prepareOwnerImageContext({sourceDir,sourceManifestPath,sourceManifestSha256,ownerSpkiPath,ownerSha256,outputDir}){
 sourceDir=absolute(sourceDir);sourceManifestPath=absolute(sourceManifestPath);ownerSpkiPath=absolute(ownerSpkiPath);outputDir=absolute(outputDir);
 check(HASH.test(sourceManifestSha256)&&HASH.test(ownerSha256));await directory(sourceDir);await directory(dirname(outputDir));
 check(sourceDir!==outputDir&&!outputDir.startsWith(sourceDir+sep)&&!sourceDir.startsWith(outputDir+sep));
 const manifestRaw=await safeRead(sourceManifestPath,4*1024*1024);check(sha(manifestRaw)===sourceManifestSha256);
 const rows=sourceManifest(manifestRaw),actual=await list(sourceDir);check(JSON.stringify(actual)===JSON.stringify(rows.map(row=>row.path).sort()));
 const key=await safeRead(ownerSpkiPath,44);validateOwnerPublicKey(key,ownerSha256);
 // Verify the whole snapshot before creating any output or writing the key.
 let total=0;const collected=[];
 for(const row of rows){const bytes=await safeRead(join(sourceDir,...row.path.split('/')),32*1024*1024,{allowEmpty:true});total+=bytes.length;check(total<=LIMIT&&sha(bytes)===row.sha256);collected.push({...row,bytes});}
 const dockerfile=collected.find(row=>row.path==='Dockerfile');check(dockerfile);
 const sourceDockerfileSha256=dockerfile.sha256;
 // The image itself must contain the selected key and pin. This build-time
 // guard prevents a dockerignore or COPY omission from creating a false claim.
 const guard='\nRUN node -e "const f=require(\'node:fs\'),c=require(\'node:crypto\'),b=f.readFileSync(\'/app/release-production/trust/owner.spki\'),s=f.readFileSync(\'/app/release-production/trust/owner.sha256\',\'utf8\');if(b.length!==44||s.length!==65||!s.endsWith(String.fromCharCode(10))||s.trim()!==\''+ownerSha256+'\'||c.createHash(\'sha256\').update(b).digest(\'hex\')!==s.trim())process.exit(1)"\n';
 dockerfile.bytes=Buffer.concat([dockerfile.bytes,Buffer.from(guard,'utf8')]);dockerfile.sha256=sha(dockerfile.bytes);
 await mkdir(outputDir,{mode:0o700});
 for(const row of collected){const target=join(outputDir,...row.path.split('/'));await ensureParent(outputDir,target);await writeNew(target,row.bytes);}
 const anchor=join(outputDir,'config','release-trust');await mkdir(anchor,{recursive:true,mode:0o755});
 await writeNew(join(anchor,'owner.spki'),key);await writeNew(join(anchor,'owner.sha256'),Buffer.from(ownerSha256+'\n','ascii'));
 const files=[...collected.map(({path,sha256})=>({path,sha256})),{path:'config/release-trust/owner.spki',sha256:ownerSha256},{path:'config/release-trust/owner.sha256',sha256:sha(Buffer.from(ownerSha256+'\n','ascii'))}].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 const contextSha256=sha(Buffer.from('reader-owner-image-context/1\0'+JSON.stringify(files),'utf8'));
 const result={format:'reader-owner-image-context/1',sourceManifestSha256,sourceDockerfileSha256,ownerPublicKeySha256:ownerSha256,contextSha256,files,productionReleaseReady:false};
 await writeNew(outputDir+'.manifest.json',Buffer.from(JSON.stringify(result,null,2)+'\n','utf8'),0o600);
 return result;
}
/** Re-hash every file immediately before an explicit, local-only image build. */
export async function inspectOwnerImageContext(outputDir,manifestPath,expectedContextSha256,expectedOwnerSha256){
 outputDir=absolute(outputDir);manifestPath=absolute(manifestPath);check(HASH.test(expectedContextSha256)&&HASH.test(expectedOwnerSha256));await directory(outputDir);
 const raw=await safeRead(manifestPath,4*1024*1024);let manifest;try{manifest=JSON.parse(raw.toString('utf8'));}catch{fail();}
 check(manifest&&manifest.format==='reader-owner-image-context/1'&&manifest.contextSha256===expectedContextSha256&&manifest.ownerPublicKeySha256===expectedOwnerSha256&&manifest.productionReleaseReady===false&&Array.isArray(manifest.files)&&manifest.files.length>0&&manifest.files.length<=COUNT);
 const rows=manifest.files.map(row=>{check(row&&typeof row.path==='string'&&typeof row.sha256==='string'&&HASH.test(row.sha256));const path=row.path==='config/release-trust/owner.spki'||row.path==='config/release-trust/owner.sha256'?row.path:name(row.path);return {path,sha256:row.sha256};}).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
 check(new Set(rows.map(row=>row.path.toLowerCase())).size===rows.length&&sha(Buffer.from('reader-owner-image-context/1\0'+JSON.stringify(rows),'utf8'))===expectedContextSha256);
 const expected=rows.map(row=>row.path).sort(),actual=await listOwnerContext(outputDir);check(JSON.stringify(expected)===JSON.stringify(actual));
 let total=0;for(const row of rows){const bytes=await safeRead(join(outputDir,...row.path.split('/')),32*1024*1024,{allowEmpty:true});total+=bytes.length;check(total<=LIMIT&&sha(bytes)===row.sha256);}
 validateOwnerPublicKey(await safeRead(join(outputDir,'config','release-trust','owner.spki'),44),expectedOwnerSha256);
 check((await safeRead(join(outputDir,'config','release-trust','owner.sha256'),65)).equals(Buffer.from(expectedOwnerSha256+'\n','ascii')));
 return {contextSha256:expectedContextSha256,ownerPublicKeySha256:expectedOwnerSha256};
}
async function listOwnerContext(root){
 const out=[];async function walk(path){for(const entry of await readdir(path,{withFileTypes:true})){
  const full=join(path,entry.name),stat=await lstat(full);check(!stat.isSymbolicLink());if(stat.isDirectory())await walk(full);
  else{check(stat.isFile());const rel=relative(root,full).replaceAll('\\','/');out.push(rel==='config/release-trust/owner.spki'||rel==='config/release-trust/owner.sha256'?rel:name(rel));check(out.length<=COUNT);}
 }}await walk(root);return out.sort();
}
function proxy(value){if(!value)return '';let u;try{u=new URL(value);}catch{fail();}check(['http:','https:'].includes(u.protocol)&&['host.docker.internal','localhost','127.0.0.1'].includes(u.hostname)&&!u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash);return u.origin;}
function run(command,args,env){return new Promise((done,reject)=>{const child=spawn(command,args,{stdio:'inherit',env,windowsHide:true});child.once('error',reject);child.once('exit',(code,signal)=>code===0&&!signal?done():reject(new Error('Local image build failed.')));});}
function imageId(configDir,tag,env){return new Promise((done,reject)=>{const child=spawn('docker',['--config',configDir,'image','inspect','--format','{{.Id}}',tag],{stdio:['ignore','pipe','ignore'],env,windowsHide:true});let data='';child.stdout.on('data',chunk=>{data+=chunk.toString('utf8');if(data.length>1024)child.kill();});child.once('error',reject);child.once('exit',(code,signal)=>{const value=data.trim();if(code===0&&!signal&&/^sha256:[a-f0-9]{64}$/.test(value))done(value);else reject(new Error('Image identity unavailable.'));});});}
export async function buildOwnerImageContext({contextDir,manifestPath,contextSha256,ownerSha256,proxyUrl=''}){
 await inspectOwnerImageContext(contextDir,manifestPath,contextSha256,ownerSha256);const p=proxy(proxyUrl),configDir=contextDir+'.docker-config-'+randomBytes(8).toString('hex');
 await mkdir(configDir,{mode:0o700});await writeNew(join(configDir,'config.json'),Buffer.from('{"auths":{}}\n'),0o600);
 const tag='reader-workbench-candidate:owner-'+randomBytes(12).toString('hex');
 const args=['--config',configDir,'buildx','build','--progress','plain','--load','--resource','memory=3g','--resource','cpu-quota=100000','--resource','cpu-period=100000'];
 if(p)args.push('--build-arg','HTTP_PROXY='+p,'--build-arg','HTTPS_PROXY='+p,'--build-arg','NO_PROXY=localhost,127.0.0.1');
 args.push('--tag',tag,contextDir);
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|COMSPEC|PATHEXT|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMDRIVE|PROGRAMDATA|ALLUSERSPROFILE|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432)$/i.test(k)));
 await run('docker',args,env);await inspectOwnerImageContext(contextDir,manifestPath,contextSha256,ownerSha256);const image=await imageId(configDir,tag,env);
 return {format:'reader-owner-image-build/1',tag,imageId:image,contextSha256,ownerPublicKeySha256:ownerSha256,pushed:false,productionReleaseReady:false};
}
export function parseOwnerImageContextOptions(args){const out={};for(const arg of args){check(/^--[a-z0-9-]+=[^\r\n]+$/.test(arg));const i=arg.indexOf('=');const key=arg.slice(2,i);check(!Object.hasOwn(out,key));out[key]=arg.slice(i+1);}return out;}
async function main(){
 const [mode,...rest]=process.argv.slice(2),o=parseOwnerImageContextOptions(rest);let result;
 if(mode==='--prepare'){const keys=['source-dir','source-manifest','source-manifest-sha256','owner-spki','owner-sha256','output-dir'];check(Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k)));const prepared=await prepareOwnerImageContext({sourceDir:o['source-dir'],sourceManifestPath:o['source-manifest'],sourceManifestSha256:o['source-manifest-sha256'],ownerSpkiPath:o['owner-spki'],ownerSha256:o['owner-sha256'],outputDir:o['output-dir']});result={format:prepared.format,sourceManifestSha256:prepared.sourceManifestSha256,ownerPublicKeySha256:prepared.ownerPublicKeySha256,contextSha256:prepared.contextSha256,manifestPath:o['output-dir']+'.manifest.json',productionReleaseReady:false};}
 else if(mode==='--build'){const keys=['context-dir','manifest','context-sha256','owner-sha256'];check(keys.every(k=>Object.hasOwn(o,k))&&Object.keys(o).every(k=>[...keys,'proxy'].includes(k)));result=await buildOwnerImageContext({contextDir:o['context-dir'],manifestPath:o.manifest,contextSha256:o['context-sha256'],ownerSha256:o['owner-sha256'],proxyUrl:o.proxy});}
 else fail();process.stdout.write(JSON.stringify(result)+'\n');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(()=>{process.stderr.write('Owner image preparation/build failed; any partial output was retained.\n');process.exitCode=1;});
