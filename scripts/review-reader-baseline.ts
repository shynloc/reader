/** Explicit, offline Owner review/signing utility. All inputs arrive over
 * inherited descriptors; this utility opens no paths and contacts no service. */
import {createPrivateKey} from 'node:crypto';
import {readSync,writeSync} from 'node:fs';
import {prepareOwnerReaderBaselineReview,signPreparedOwnerReaderBaseline} from '../src/lib/workbench/production-reader-baseline-review';
import type {MigrationReaderContext} from '../src/lib/workbench/private-migration-reader';

const MAX_INPUT=192*1024*1024,MAX_ARTIFACT=128*1024*1024,MAX_KEY=8192;
function fail():never{throw new Error('input_refused');}
function check(value:unknown):asserts value{if(!value)fail();}
function exact(value:unknown,keys:string[]):asserts value is Record<string,unknown>{
  check(value&&typeof value==='object'&&!Array.isArray(value));
  check(Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key)));
}
function descriptor(arg:string,prefix:string){
  check(arg.startsWith(prefix));const text=arg.slice(prefix.length);check(/^[3-9]\d*$/.test(text)||/^[1-9]\d+$/.test(text));
  const value=Number(text);check(Number.isSafeInteger(value)&&value>=3);return value;
}
async function input(){
  const chunks:Buffer[]=[];let size=0;
  for await(const chunk of process.stdin){const bytes=Buffer.from(chunk);size+=bytes.length;check(size<=MAX_INPUT);chunks.push(bytes);}
  check(size>0);const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
  const value:unknown=JSON.parse(text);
  // Canonical compact JSON also excludes duplicate keys and alternate escapes.
  check(JSON.stringify(value)===text);return value;
}
function artifact(value:unknown){
  check(typeof value==='string'&&value.length>0&&value.length<=Math.ceil(MAX_ARTIFACT/3)*4&&/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value));
  const result=Buffer.from(value,'base64');check(result.length>0&&result.length<=MAX_ARTIFACT&&result.toString('base64')===value);return result;
}
function keyFromDescriptor(fd:number){
  const chunks:Buffer[]=[];let size=0;
  try{
    for(;;){const chunk=Buffer.alloc(1024);let count:number;try{count=readSync(fd,chunk,0,chunk.length,null);}catch(error){chunk.fill(0);throw error;}
      if(!count){chunk.fill(0);break;}size+=count;if(size>MAX_KEY){chunk.fill(0);fail();}chunks.push(chunk.subarray(0,count));}
    check(size>0);const encoded=Buffer.concat(chunks);try{return createPrivateKey({key:encoded,format:'der',type:'pkcs8'});}finally{encoded.fill(0);}
  }finally{for(const part of chunks)part.fill(0);}
}
function writeAll(fd:number,bytes:Buffer){let offset=0;while(offset<bytes.length){const written=writeSync(fd,bytes,offset,bytes.length-offset);check(written>0);offset+=written;}}
async function main(){
  const args=process.argv.slice(2),review=args.length===1&&args[0]==='--review';
  const signing=args.length===3&&args[0]==='--sign';check(review||signing);
  const request=await input();exact(request,review?['context','artifactBase64']:['context','artifactBase64','reviewed']);
  const bytes=artifact(request.artifactBase64),context=request.context as MigrationReaderContext;
  if(review){process.stdout.write(JSON.stringify(prepareOwnerReaderBaselineReview(context,bytes))+'\n');return;}
  const keyFd=descriptor(args[1],'--key-fd='),outputFd=descriptor(args[2],'--output-fd=');check(keyFd!==outputFd);
  exact(request.reviewed,['contextSha256','artifactSha256']);
  const key=keyFromDescriptor(keyFd);
  const signed=signPreparedOwnerReaderBaseline(context,bytes,request.reviewed as {contextSha256:string;artifactSha256:string},key);
  writeAll(outputFd,Buffer.from(JSON.stringify(signed),'utf8'));
  process.stdout.write(JSON.stringify({ok:true,contextSha256:signed.contextSha256,artifactSha256:signed.artifactSha256})+'\n');
}
main().catch(()=>{process.stderr.write('{"ok":false,"code":"baseline_review_refused"}\n');process.exitCode=1;});
