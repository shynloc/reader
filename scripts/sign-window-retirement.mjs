/** Sign one already reviewed retirement decision or completed receipt.
 * Stdin carries non-secret structured evidence; FD 3 is the existing Owner key.
 * This program verifies structure and bindings, not archive contents or host state.
 */
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sha=value=>createHash('sha256').update(value).digest('hex');
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const fail=()=>{throw new Error('retirement_signing_refused');};
function exact(value,keys){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||!keys.every(k=>Object.hasOwn(value,k)))fail();}
function canonical(value){
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
  if(typeof value==='string'&&/[^\x20-\x7e]/.test(value))fail();
  if(value===null||typeof value==='string'||typeof value==='boolean'||Number.isSafeInteger(value))return JSON.stringify(value);
  fail();
}
function run(args,input,withKey){return new Promise((resolve,reject)=>{
  const signer=join(dirname(fileURLToPath(import.meta.url)),'sign-host-quarantine-review.mjs');
  const p=spawn(process.execPath,[signer,...args],{stdio:['pipe','pipe','pipe',withKey?3:'ignore'],windowsHide:true});
  let chunks=[],size=0;p.stdout.on('data',b=>{size+=b.length;if(size>16384)p.kill();else chunks.push(b)});p.stderr.resume();
  p.once('error',reject);p.once('close',code=>{if(code!==0||size>16384)return reject(new Error('retirement signer failed'));try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))}catch{reject(new Error('retirement signer output invalid'))}});
  p.stdin.end(JSON.stringify(input));
});}
let raw=Buffer.alloc(0);for await(const chunk of process.stdin){raw=Buffer.concat([raw,chunk]);if(raw.length>65536)fail();}
const input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
exact(input,['phase','policy','completion','ownerPublicKeySha256']);
if(!['initial','completion'].includes(input.phase)||!hex(input.ownerPublicKeySha256))fail();
const policy=input.policy;exact(policy,['format','review','writerPolicySha256']);
if(policy.format!=='reader-window-retirement-policy/1'||!hex(policy.writerPolicySha256))fail();
const review=policy.review;exact(review,['format','oldGeneration','ownerPublicKeySha256','replayCount','replayTipSha256','archiveManifestSha256','nftSnapshotSha256']);
if(review.format!=='reader-window-retirement-review/1'||!['oldGeneration','ownerPublicKeySha256','replayTipSha256','archiveManifestSha256','nftSnapshotSha256'].every(k=>hex(review[k]))||review.ownerPublicKeySha256!==input.ownerPublicKeySha256||!Number.isSafeInteger(review.replayCount)||review.replayCount<0)fail();
const policyHash=sha(Buffer.from(canonical(policy)+'\n','ascii'));let bound=policyHash;
if(input.phase==='initial'){if(input.completion!==null)fail();}
else{
  const expected={format:'reader-window-retirement-complete/1',oldGeneration:review.oldGeneration,policySha256:policyHash,archiveManifestSha256:review.archiveManifestSha256,nftSnapshotSha256:review.nftSnapshotSha256,replayCount:review.replayCount,replayTipSha256:review.replayTipSha256,archiveVerified:true,nftRetired:true};
  if(canonical(input.completion)!==canonical(expected))fail();
  bound=sha(Buffer.from(canonical(expected)+'\n','ascii'));
}
const parameters={scope:'retire-window',generation:review.oldGeneration,writerPolicySha256:policy.writerPolicySha256,pgPolicySha256:bound,ownerPublicKeySha256:review.ownerPublicKeySha256};
const unsigned=await run(['--prepare'],parameters,false);const signed=await run(['--sign'],unsigned,true);
process.stdout.write(JSON.stringify(signed)+'\n');
