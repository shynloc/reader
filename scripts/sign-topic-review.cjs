/** Local Owner signer; private key is only read from FD 3. The approved
 * release's protocol functions produce and validate exact signing bytes. */
const {createHash,createPrivateKey,createPublicKey,sign} = require('node:crypto');
const {fstatSync,readSync,closeSync} = require('node:fs');
const path = require('node:path');
const fail=()=>{throw new Error('topic signing refused');};
const check=x=>{if(!x)fail();};
function exact(value,keys){check(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===[...keys].sort().join(','));}
function key(){
 const pieces=[];let size=0;
 try{
  const st=fstatSync(3);check(st.isFile()||st.isFIFO()||st.isSocket()||process.platform==='win32'&&(st.mode&0o170000)===0o010000);
  if(st.isFile()&&process.platform!=='win32')check(st.nlink===1&&(st.mode&0o077)===0&&st.uid===process.getuid());
  for(;;){const b=Buffer.alloc(1024),n=readSync(3,b,0,b.length,null);if(!n){b.fill(0);break;}size+=n;check(size<=8192);pieces.push(b.subarray(0,n));}
  check(size>0);const data=Buffer.concat(pieces);try{const result=createPrivateKey({key:data,format:'der',type:'pkcs8'});check(result.asymmetricKeyType==='ed25519');return result;}finally{data.fill(0);}
 }finally{for(const p of pieces)p.fill(0);try{closeSync(3);}catch{}}
}
async function main(){
 check(process.argv.length===4&&['proposal','execution','write'].includes(process.argv[2])&&path.isAbsolute(process.argv[3]));
 let data=Buffer.alloc(0);for await(const part of process.stdin){data=Buffer.concat([data,Buffer.from(part)]);check(data.length<=1048576);}
 const v=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(data));exact(v,['review','expectedPublicKeySha256','intent']);
 check(typeof v.expectedPublicKeySha256==='string'&&/^[a-f0-9]{64}$/.test(v.expectedPublicKeySha256));
 const execution=require(path.join(process.argv[3],'src','lib','workbench','production-topic-execution.js'));
 const transition=require(path.join(process.argv[3],'src','lib','workbench','production-topic-transition.js'));
 let bytes;
 if(process.argv[2]==='proposal'){
  check(v.intent===null);bytes=transition.productionTopicReviewSigningBytes(v.review);
 }else if(process.argv[2]==='execution'){
  exact(v.review,['format','intentSha256','issuedAt','expiresAt','nonce']);
  check(v.review.format==='reader-production-topic-execution-review/1');
  const fingerprint=require(path.join(process.argv[3],'src','lib','workbench','private-release-authority.js')).privateReleaseFingerprint;
  check(v.review.intentSha256===fingerprint(v.intent));
  bytes=execution.productionTopicExecutionSigningBytes({intent:v.intent,issuedAt:v.review.issuedAt,expiresAt:v.review.expiresAt,nonce:v.review.nonce});
 }else{check(v.intent===null);bytes=execution.productionTopicWriteSigningBytes(v.review);}
 const now=Date.now();check(now>=Date.parse(v.review.issuedAt)&&now<Date.parse(v.review.expiresAt));
 const privateKey=key(),pub=createPublicKey(privateKey).export({format:'der',type:'spki'});
 check(createHash('sha256').update(pub).digest('hex')===v.expectedPublicKeySha256);
 process.stdout.write(JSON.stringify({ownerSignature:sign(null,bytes,privateKey).toString('base64url')})+'\n');
}
main().catch(()=>{process.stderr.write('{"ok":false,"code":"topic_signing_refused"}\n');process.exitCode=1;});
