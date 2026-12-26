/** Fixed preflight of the exact final private source. It reads only the
 * mounted encrypted package and master key, never database credentials, target
 * state or caller-selected paths. It does not expose archive bytes or content. */
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {verifyFinalSourcePackage} from '../src/lib/workbench/final-source-package';
import {privateReleaseFingerprint} from '../src/lib/workbench/private-release-authority';
import {privateReleasePackageSource} from './private-migration-release';
const MASTER='/run/reader-production-secrets/master',SOURCE='/run/reader-production-input/source.rwbfp';
function check(value:unknown):asserts value{if(!value)throw new Error('source_observation_refused');}
async function secret(){
  check(process.platform==='linux'&&typeof process.getuid==='function'&&process.getuid()===100);
  const path=await lstat(MASTER,{bigint:true});check(path.isFile()&&!path.isSymbolicLink()&&path.nlink===1n&&path.uid===100n&&(path.mode&0o777n)===0o600n&&path.size>=32n&&path.size<=30002n&&await realpath(MASTER)===MASTER);
  const handle=await open(MASTER,constants.O_RDONLY|constants.O_NOFOLLOW);let bytes:Buffer|undefined;
  try{const before=await handle.stat({bigint:true});check(before.dev===path.dev&&before.ino===path.ino&&before.size===path.size&&before.mtimeNs===path.mtimeNs&&before.ctimeNs===path.ctimeNs);bytes=await handle.readFile();const after=await handle.stat({bigint:true}),linked=await lstat(MASTER,{bigint:true});check(after.dev===before.dev&&after.ino===before.ino&&after.size===before.size&&after.mtimeNs===before.mtimeNs&&after.ctimeNs===before.ctimeNs&&linked.dev===before.dev&&linked.ino===before.ino&&linked.mtimeNs===before.mtimeNs&&linked.ctimeNs===before.ctimeNs);let value=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(value.endsWith('\n'))value=value.slice(0,-1);if(value.endsWith('\r'))value=value.slice(0,-1);check(value.length>=32&&value.length<=30000&&!/[\r\n\0]/.test(value));return value;}finally{bytes?.fill(0);await handle.close();}
}
async function main(){
  check(process.argv.length===2);let raw='';for await(const value of process.stdin){raw+=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(value));check(Buffer.byteLength(raw)<=1024);}const request=JSON.parse(raw) as Record<string,unknown>;
  check(request&&Object.keys(request).length===1&&typeof request.sourceId==='string'&&/^[a-f0-9]{64}$/.test(request.sourceId));
  const digest=createHash('sha256');async function* source(){for await(const chunk of privateReleasePackageSource(SOURCE)){digest.update(chunk);yield chunk;}}
  const verified=await verifyFinalSourcePackage({source:source(),masterKey:await secret(),expectedSourceId:request.sourceId,sink:{async write(){},async complete(){},async abort(){}}});
  const r=verified.receipt,s=r.snapshot,review={sourceId:r.sourceId,bootId:r.bootId,instanceId:r.instanceId,jobId:r.jobId,receiptSha256:privateReleaseFingerprint(r),artifactId:s.artifactId,cipherSha256:s.cipherSha256,plaintextSha256:s.plaintextSha256,databaseSha256:s.databaseSha256,schemaSha256:s.schemaSha256};
  process.stdout.write(JSON.stringify({format:'reader-private-source-observation/1',sourceSha256:digest.digest('hex'),review})+'\n');
}
main().catch(()=>{process.stderr.write('{"ok":false,"code":"source_observation_refused"}\n');process.exitCode=1;});
