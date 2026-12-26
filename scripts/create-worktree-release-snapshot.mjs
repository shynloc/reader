/** Copy only explicitly releasable application sources to a new snapshot.
 * This tool does not read environment files, private data or private keys. */
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,readdir,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {privateReleaseBundleSources} from './build-private-release.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const fixed=['Dockerfile','.dockerignore','package.json','package-lock.json','next.config.ts','next-env.d.ts','tsconfig.json','tsconfig.private-release.json',
 'docs/sources.json','docs/scheduler-meta.json','docs/SCHEDULER_TASK_ID.txt',
 'data/health/hermes-reader-2026-10-28.snapshot.json','data/legacy/studio-public-seed.json','data/legacy/x-workbench-data.json','data/reader/reader-business-baseline.json',
 'config/release-trust/.keep','config/release-trust/README.md',
 'scripts/migrate-deployment.mjs','scripts/migrate.mjs','scripts/migrate-workbench.mjs','scripts/arm-owner-claim.mjs','scripts/build-private-release.mjs','scripts/private-production-runner.sh','scripts/reader-host-status-client.cjs',...privateReleaseBundleSources];
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=()=>{throw new Error('Release snapshot refused; partial output retained.');};
function check(value){if(!value)fail();}
function fileStamp(s){return [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs].join(':');}
async function entries(root){const values=[];async function walk(path){for(const item of await readdir(path,{withFileTypes:true})){
 const full=join(path,item.name),stat=await lstat(full);check(!stat.isSymbolicLink());
 if(stat.isDirectory())await walk(full);else{check(stat.isFile());values.push(relative(ROOT,full).split(sep).join('/'));}
 }}await walk(root);return values;}
async function read(path){const absolute=join(ROOT,...path.split('/')),before=await lstat(absolute);check(before.isFile()&&!before.isSymbolicLink()&&before.nlink===1&&before.size<=32*1024*1024);
 const handle=await open(absolute,constants.O_RDONLY|(constants.O_NOFOLLOW||0));try{const opened=await handle.stat();check(fileStamp(opened)===fileStamp(before));const data=await handle.readFile();check(data.length===before.size&&fileStamp(await handle.stat())===fileStamp(before)&&fileStamp(await lstat(absolute))===fileStamp(before));return data;}finally{await handle.close();}}
async function save(path,bytes){const handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW||0),0o600);try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}}
export async function createWorktreeReleaseSnapshot(output){
 check(typeof output==='string'&&isAbsolute(output)&&resolve(output)===output&&!/[\x00-\x1f]/.test(output));const parent=dirname(output),actualParent=await realpath(parent),stat=await lstat(parent);check(actualParent===parent&&stat.isDirectory()&&!stat.isSymbolicLink());
 const names=[...new Set([...fixed,...await entries(join(ROOT,'src')),...await entries(join(ROOT,'public'))])].sort();check(names.length>0&&names.length<=10000&&new Set(names.map(x=>x.toLowerCase())).size===names.length);
 const files=[];let total=0;for(const path of names){check(!path.split('/').some(part=>/^(?:\.env.*|\.git|node_modules|var|qa|tests|__pycache__|\.next.*)$/i.test(part)));const bytes=await read(path);total+=bytes.length;check(total<=256*1024*1024);files.push({path,sha256:digest(bytes),bytes});}
 await mkdir(output,{mode:0o700});for(const file of files){const destination=join(output,...file.path.split('/'));await mkdir(dirname(destination),{recursive:true,mode:0o700});await save(destination,file.bytes);}
 for(const file of files)check(digest(await read(file.path))===file.sha256);
 const manifest={format:'reader-workbench-local-snapshot/1',files:files.map(({path,sha256})=>({path,sha256}))};const raw=Buffer.from(JSON.stringify(manifest,null,2)+'\n','utf8'),manifestPath=output+'.manifest.json';await save(manifestPath,raw);
 return {format:manifest.format,output,manifestPath,manifestSha256:digest(raw),files:files.length};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2);if(args.length!==2||args[0]!=='--output-dir'){process.stderr.write('Use --output-dir <new absolute directory>.\n');process.exitCode=2;}
 else createWorktreeReleaseSnapshot(args[1]).then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(()=>{process.stderr.write('Release snapshot failed; any partial output was retained.\n');process.exitCode=1;});
}
