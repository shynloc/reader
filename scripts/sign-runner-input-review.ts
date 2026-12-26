/** Offline Owner input approval. Stdin contains {review,ownerPublicKeySha256};
 * the already-open FD 3 supplies an Ed25519 PKCS#8 DER key. No path or network
 * is accessed and no key is generated. */
import {createHash,createPrivateKey,createPublicKey,sign} from 'node:crypto';
import {closeSync,fstatSync,readSync} from 'node:fs';
import {productionRunnerInputReviewSigningBytes} from '../src/lib/workbench/production-runner-input-review';

function check(value:unknown):asserts value{if(!value)throw new Error('review_refused');}
function key(){
 const parts:Buffer[]=[];let size=0;
 try{const item=fstatSync(3);check(item.isFile()||item.isFIFO()||item.isSocket()||process.platform==='win32'&&(item.mode&0o170000)===0o010000);if(item.isFile()&&process.platform==='linux')check(item.nlink===1&&(item.mode&0o077)===0&&item.uid===process.getuid?.());
  for(;;){const b=Buffer.alloc(1024),n=readSync(3,b,0,b.length,null);if(!n){b.fill(0);break;}size+=n;check(size<=8192);parts.push(b.subarray(0,n));}
  check(size>0);const der=Buffer.concat(parts);try{const result=createPrivateKey({key:der,format:'der',type:'pkcs8'});check(result.asymmetricKeyType==='ed25519');return result;}finally{der.fill(0);}
 }finally{for(const b of parts)b.fill(0);try{closeSync(3);}catch{}}
}
async function main(){
 check(process.argv.length===2);let data=Buffer.alloc(0);for await(const chunk of process.stdin){const part=Buffer.from(chunk);check(data.length+part.length<=16384);data=Buffer.concat([data,part]);}
 const text=new TextDecoder('utf8',{fatal:true}).decode(data).replace(/\n$/,''),input=JSON.parse(text) as Record<string,unknown>;
 check(input&&Object.keys(input).length===2&&Object.hasOwn(input,'review')&&Object.hasOwn(input,'ownerPublicKeySha256')&&typeof input.ownerPublicKeySha256==='string'&&/^[a-f0-9]{64}$/.test(input.ownerPublicKeySha256));
 const review=input.review as Record<string,unknown>,bytes=productionRunnerInputReviewSigningBytes(review),now=Date.now();check(now>=Date.parse(String(review.issuedAt))&&now<Date.parse(String(review.expiresAt)));
 const privateKey=key(),publicDer=createPublicKey(privateKey).export({type:'spki',format:'der'});check(createHash('sha256').update(publicDer).digest('hex')===input.ownerPublicKeySha256);
 process.stdout.write(JSON.stringify({...review,signature:sign(null,bytes,privateKey).toString('base64url')})+'\n');
}
main().catch(()=>{process.stderr.write('{"ok":false,"code":"runner_input_signing_refused"}\n');process.exitCode=1;});
