/** Offline preparation and independent signing of a topic-write challenge.
 * Input is one compact JSON line on stdin; --sign reads one Ed25519 PKCS#8
 * DER key from already-open FD 3. No path or service is accessed. */
import {createPrivateKey,randomBytes,sign} from 'node:crypto';
import {readSync} from 'node:fs';
import {productionTopicWriteSigningBytes} from '../src/lib/workbench/production-topic-execution';

function check(value:unknown):asserts value{if(!value)throw new Error('refused');}
function readKey(fd:number){const pieces:Buffer[]=[];let total=0;try{for(;;){const part=Buffer.alloc(1024),n=readSync(fd,part,0,part.length,null);if(!n){part.fill(0);break;}total+=n;check(total<=8192);pieces.push(part.subarray(0,n));}check(total>0);const der=Buffer.concat(pieces);try{const key=createPrivateKey({key:der,format:'der',type:'pkcs8'});check(key.asymmetricKeyType==='ed25519');return key;}finally{der.fill(0);}}finally{for(const piece of pieces)piece.fill(0);}}
async function main(){
 check(process.argv.length===3&&['--prepare','--sign'].includes(process.argv[2]));let input=Buffer.alloc(0);for await(const chunk of process.stdin){const bytes=Buffer.from(chunk);check(input.length+bytes.length<=16384);input=Buffer.concat([input,bytes]);}
 const text=new TextDecoder('utf-8',{fatal:true}).decode(input).replace(/\n$/,'');const challenge=JSON.parse(text) as Record<string,unknown>;check(JSON.stringify(challenge)===text&&challenge&&typeof challenge==='object'&&!Array.isArray(challenge));
 if(process.argv[2]==='--sign'){const bytes=productionTopicWriteSigningBytes(challenge),key=readKey(3);process.stdout.write(JSON.stringify({signature:sign(null,bytes,key).toString('base64url')})+'\n');return;}
 const fields=['format','operationId','bindingFingerprint','leaseSha256','executionSha256','placementIntentSha256','expiresNoLaterThan'];check(Object.keys(challenge).length===fields.length&&fields.every(field=>Object.hasOwn(challenge,field))&&challenge.format==='reader-production-topic-write-challenge/1'&&typeof challenge.expiresNoLaterThan==='string');
 const now=Date.now(),upper=Date.parse(challenge.expiresNoLaterThan);check(Number.isSafeInteger(now)&&Number.isSafeInteger(upper)&&upper>now+1000);
 const review={format:'reader-production-topic-write-review/1',operationId:challenge.operationId,bindingFingerprint:challenge.bindingFingerprint,leaseSha256:challenge.leaseSha256,executionSha256:challenge.executionSha256,placementIntentSha256:challenge.placementIntentSha256,issuedAt:new Date(now).toISOString(),expiresAt:new Date(Math.min(now+5*60_000,upper)).toISOString(),nonce:randomBytes(32).toString('hex')};
 productionTopicWriteSigningBytes(review);process.stdout.write(JSON.stringify(review)+'\n');
}
main().catch(()=>{process.stderr.write('{"ok":false,"code":"topic_write_signing_refused"}\n');process.exitCode=1;});
