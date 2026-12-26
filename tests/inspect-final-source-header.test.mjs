import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,openSync,closeSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {inspectFinalSourceHeader} from '../scripts/inspect-final-source-header.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
test('source ID is only a candidate until native receipt authentication',()=>{
 const dir=mkdtempSync(join(tmpdir(),'reader-header-test-'));
 try{
  const body=Buffer.concat([Buffer.from('RWBSP01\n'),Buffer.alloc(32,7)]),header=Buffer.from(JSON.stringify({format:'reader-final-source-package/1',receipt:{sourceId:'a'.repeat(64)},snapshot:{archive:{bytes:body.length,cipherHash:sha(body)}}}));
  const n=Buffer.alloc(4);n.writeUInt32BE(header.length);const bytes=Buffer.concat([Buffer.from('RWBFP01\n'),n,header,body]),p=join(dir,'source');writeFileSync(p,bytes);
  const fd=openSync(p,'r');try{const value=inspectFinalSourceHeader(fd);assert.equal(value.sourceId,'a'.repeat(64));assert.equal(value.sourceSha256,sha(bytes));assert.equal(value.authenticated,false);assert.equal(value.requiresNativeSourceObserver,true);}finally{closeSync(fd);}
  bytes[bytes.length-1]^=1;writeFileSync(p,bytes);const changed=openSync(p,'r');try{assert.throws(()=>inspectFinalSourceHeader(changed));}finally{closeSync(changed);}
 }finally{rmSync(dir,{recursive:true,force:true});}
});
