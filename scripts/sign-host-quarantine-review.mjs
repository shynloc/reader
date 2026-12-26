/** Offline Owner approval. stdin is compact JSON; --sign reads a PKCS#8 DER
 * Ed25519 key from inherited FD 3. It opens no path and contacts no service. */
import {createHash,createPrivateKey,createPublicKey,randomBytes,sign} from 'node:crypto';
import {closeSync,fstatSync,readSync} from 'node:fs';

const scopes=new Set(['writers','postgres','runner','production-runner','fence-holder','network-fence','media-fence','media-provision','clone-gate','pg-provision','pg-import','reader-freeze','cutover-release','source-release','restart-window','restart-restore','retire-window','state-provision']);
const hash=/^[a-f0-9]{64}$/,domain='reader-workbench:host-quarantine-review:v1\0';
const fail=()=>{throw new Error('review_refused');};
const check=value=>{if(!value)fail();};
function exact(value,keys){check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k)));}
function validate(value){
 const keys=['format','scope','generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256','nonce','issuedAtMs','expiresAtMs'];exact(value,keys);
 check(value.format==='reader-host-quarantine-review/1'&&scopes.has(value.scope)&&['generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256','nonce'].every(k=>typeof value[k]==='string'&&hash.test(value[k])));
 check(Number.isSafeInteger(value.issuedAtMs)&&value.issuedAtMs>=0&&Number.isSafeInteger(value.expiresAtMs)&&value.expiresAtMs>value.issuedAtMs&&value.expiresAtMs-value.issuedAtMs<=15*60_000);
 return Buffer.from(domain+'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+JSON.stringify(value[k])).join(',')+'}','ascii');
}
function privateKey(){
 const fd=3,parts=[];let size=0;
 try{
  const info=fstatSync(fd);check(info.isFile()||info.isFIFO()||info.isSocket()||process.platform==='win32'&&(info.mode&0o170000)===0o010000);
  if(info.isFile()&&process.platform!=='win32')check(info.nlink===1&&(info.mode&0o077)===0&&info.uid===process.getuid());
  for(;;){const bytes=Buffer.alloc(1024),count=readSync(fd,bytes,0,bytes.length,null);if(!count){bytes.fill(0);break;}size+=count;if(size>8192){bytes.fill(0);fail();}parts.push(bytes.subarray(0,count));}
  check(size>0);const der=Buffer.concat(parts);try{const key=createPrivateKey({key:der,format:'der',type:'pkcs8'});check(key.asymmetricKeyType==='ed25519');return key;}finally{der.fill(0);}
 }finally{for(const part of parts)part.fill(0);try{closeSync(fd);}catch{}}
}
async function main(){
 check(process.argv.length===3&&['--prepare','--sign'].includes(process.argv[2]));let input=Buffer.alloc(0);
 for await(const chunk of process.stdin){const bytes=Buffer.from(chunk);check(input.length+bytes.length<=8192);input=Buffer.concat([input,bytes]);}
 const text=new TextDecoder('utf-8',{fatal:true}).decode(input).replace(/\n$/,'');const value=JSON.parse(text);check(JSON.stringify(value)===text);
 if(process.argv[2]==='--prepare'){
  const keys=['scope','generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256'];exact(value,keys);const now=Date.now();
  const review={format:'reader-host-quarantine-review/1',...value,nonce:randomBytes(32).toString('hex'),issuedAtMs:now,expiresAtMs:now+5*60_000};validate(review);process.stdout.write(JSON.stringify(review)+'\n');return;
 }
 const bytes=validate(value),now=Date.now();check(now>=value.issuedAtMs&&now<value.expiresAtMs);
 const key=privateKey(),publicDer=createPublicKey(key).export({type:'spki',format:'der'});check(createHash('sha256').update(publicDer).digest('hex')===value.ownerPublicKeySha256);
 process.stdout.write(JSON.stringify({...value,signature:sign(null,bytes,key).toString('base64url')})+'\n');
}
main().catch(()=>{process.stderr.write('{"ok":false,"code":"host_review_signing_refused"}\n');process.exitCode=1;});
