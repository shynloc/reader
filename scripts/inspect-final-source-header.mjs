/** Extract a candidate source ID from the fixed package on inherited FD 3.
 * The encrypted body is hashed but the receipt MAC is NOT verified here. The
 * native source observer must authenticate it with the original master key. */
import {createHash} from 'node:crypto';
import {fstatSync, readSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const fail=()=>{throw new Error('source_header_refused');};
const hash=/^[a-f0-9]{64}$/;
export function inspectFinalSourceHeader(fd=3){
 const before=fstatSync(fd,{bigint:true});
 if(!before.isFile()||before.nlink!==1n||before.size<40n||before.size>1073774604n)fail();
 let pos=0;const packageHash=createHash('sha256');
 const take=n=>{const result=Buffer.alloc(n);let done=0;while(done<n){const got=readSync(fd,result,done,n-done,pos);if(got<=0)fail();pos+=got;done+=got;}packageHash.update(result);return result;};
 const prefix=take(12);if(!prefix.subarray(0,8).equals(Buffer.from('RWBFP01\n')))fail();
 const length=prefix.readUInt32BE(8);if(length<1||length>32768)fail();
 let header;try{header=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(take(length)));}catch{fail();}
 const sourceId=header?.receipt?.sourceId,archive=header?.snapshot?.archive;
 if(header?.format!=='reader-final-source-package/1'||typeof sourceId!=='string'||!hash.test(sourceId)||!archive||!Number.isSafeInteger(archive.bytes)||archive.bytes<28||archive.bytes>1073741824||typeof archive.cipherHash!=='string'||!hash.test(archive.cipherHash)||BigInt(12+length+archive.bytes)!==before.size)fail();
 const cipher=createHash('sha256');let remaining=archive.bytes,first=true;
 while(remaining){const bytes=take(Math.min(remaining,1024*1024));if(first&&!bytes.subarray(0,8).equals(Buffer.from('RWBSP01\n')))fail();first=false;cipher.update(bytes);remaining-=bytes.length;}
 if(cipher.digest('hex')!==archive.cipherHash)fail();
 const after=fstatSync(fd,{bigint:true});
 for(const k of ['dev','ino','size','mtimeNs','ctimeNs','nlink'])if(before[k]!==after[k])fail();
 return {format:'reader-final-source-header-candidate/1',sourceId,sourceSha256:packageHash.digest('hex'),authenticated:false,requiresNativeSourceObserver:true};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{if(process.argv.length!==2)fail();process.stdout.write(JSON.stringify(inspectFinalSourceHeader())+'\n');}
 catch{process.stderr.write('{"ok":false,"code":"source_header_refused"}\n');process.exitCode=1;}
}
