import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readJson} from '../src/lib/workbench/errors';

const bounded=async<T>(value:Promise<T>)=>Promise.race([value,new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('请求处理超时')),1000))]);

test('oversized cloned streams reject without waiting for the unused tee branch and stop reading',async()=>{
 let pulls=0,cancelled=false;const stream=new ReadableStream<Uint8Array>({pull(controller){pulls++;controller.enqueue(new Uint8Array(64));},cancel(){cancelled=true;}});
 const request=new Request('http://localhost',{method:'POST',body:stream,duplex:'half'} as RequestInit),copy=request.clone();
 await assert.rejects(bounded(readJson(request,10)),error=>(error as {status?:number;code?:string}).status===413&&(error as {code?:string}).code==='body_too_large');
 await bounded(copy.body!.cancel());assert.equal(cancelled,true);assert.ok(pulls<10,'超限后不应持续读取');
});

test('declared oversize is rejected without waiting for a hostile cancel callback',async()=>{
 let cancelled=false;const stream=new ReadableStream<Uint8Array>({cancel(){cancelled=true;return new Promise<void>(()=>{});}});
 const request=new Request('http://localhost',{method:'POST',headers:{'content-length':'11'},body:stream,duplex:'half'} as RequestInit);
 await assert.rejects(bounded(readJson(request,10)),error=>(error as {status?:number}).status===413);assert.equal(cancelled,true);
});

test('valid bodies still parse unchanged',async()=>{
 const request=new Request('http://localhost',{method:'POST',body:'{"value":"0.1000000000000000001","count":2}'});assert.deepEqual(await readJson(request),{value:'0.1000000000000000001',count:2});
});
