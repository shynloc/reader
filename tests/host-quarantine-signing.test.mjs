import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,verify} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('../scripts/sign-host-quarantine-review.mjs',import.meta.url));
function run(mode,value,key){return new Promise((resolve,reject)=>{
 const child=spawn(process.execPath,[script,mode],{stdio:['pipe','pipe','pipe','pipe']}),out=[],err=[];
 child.stdout.on('data',x=>out.push(x));child.stderr.on('data',x=>err.push(x));child.on('error',reject);
 child.on('close',code=>resolve({code,stdout:Buffer.concat(out).toString(),stderr:Buffer.concat(err).toString()}));
 child.stdin.end(JSON.stringify(value));child.stdio[3].end(key||Buffer.alloc(0));
 });}
test('offline host approval signs the reviewed fields with the matching Owner key',async()=>{
 const pair=generateKeyPairSync('ed25519'),key=pair.privateKey.export({format:'der',type:'pkcs8'}),publicDer=pair.publicKey.export({format:'der',type:'spki'});
 const request={scope:'reader-freeze',generation:'1'.repeat(64),writerPolicySha256:'2'.repeat(64),pgPolicySha256:'3'.repeat(64),ownerPublicKeySha256:createHash('sha256').update(publicDer).digest('hex')};
 const prepared=await run('--prepare',request);assert.equal(prepared.code,0);const review=JSON.parse(prepared.stdout);
 const signed=await run('--sign',review,key);assert.equal(signed.code,0);const {signature,...unsigned}=JSON.parse(signed.stdout);
 assert.deepEqual(unsigned,review);const canonical='{'+Object.keys(unsigned).sort().map(k=>JSON.stringify(k)+':'+JSON.stringify(unsigned[k])).join(',')+'}';
 assert.equal(verify(null,Buffer.from('reader-workbench:host-quarantine-review:v1\0'+canonical,'ascii'),pair.publicKey,Buffer.from(signature,'base64url')),true);
 const other=generateKeyPairSync('ed25519').privateKey.export({format:'der',type:'pkcs8'}),rejected=await run('--sign',review,other);
 assert.equal(rejected.code,1);assert.equal(rejected.stdout,'');key.fill(0);other.fill(0);
});
