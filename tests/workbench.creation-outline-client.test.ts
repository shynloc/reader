import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createOutlineClient} from '../src/lib/workbench/creation-outline-client';

class FakeWorker {
  onmessage: Worker['onmessage'] = null;
  onerror: Worker['onerror'] = null;
  onmessageerror: Worker['onmessageerror'] = null;
  sent: any[] = [];
  terminated = 0;
  throwOnSend = false;
  postMessage(message: any) {if (this.throwOnSend) throw new Error('private details'); this.sent.push(message);}
  terminate() {this.terminated++;}
  respond(data: unknown) {this.onmessage?.call(this as unknown as Worker,{data} as MessageEvent);}
  error() {let prevented=false;this.onerror?.call(this as unknown as Worker,{preventDefault(){prevented=true;}} as ErrorEvent);return prevented;}
  messageError() {this.onmessageerror?.call(this as unknown as Worker,{} as MessageEvent);}
}
const entry = {level: 1, label: '标题', from: 0, to: 4, line: 1};
const abort = (error: unknown) => error instanceof Error && error.name === 'AbortError';
const failure = (error: unknown) => error instanceof Error && error.message === '文章大纲暂时不可用，请关闭后重试。';

test('latest request wins and stale worker responses cannot resolve it',async()=>{
  const worker=new FakeWorker(),client=createOutlineClient(()=>worker);
  const first=client.request('# 旧稿');
  const cancelled=assert.rejects(first,abort);
  const second=client.request('# 标题');
  await cancelled;
  assert.deepEqual(worker.sent,[{id:1,source:'# 旧稿'},{id:2,source:'# 标题'}]);
  worker.respond({id:1,ok:true,headings:[{...entry,label:'旧稿'}]});
  let done=false;void second.then(()=>{done=true;});await Promise.resolve();assert.equal(done,false);
  worker.respond({id:2,ok:true,headings:[entry]});
  assert.deepEqual(await second,[entry]);client.dispose();assert.equal(worker.terminated,1);
});

test('dispose cancels pending work, ignores late responses and is idempotent',async()=>{
  const worker=new FakeWorker(),client=createOutlineClient(()=>worker),pending=client.request('# 标题');
  client.dispose();client.dispose();await assert.rejects(pending,abort);
  worker.respond({id:1,ok:true,headings:[entry]});await assert.rejects(client.request('# 标题'),abort);
  assert.equal(worker.terminated,1);
});

test('missing Worker and constructor errors are reported without leaking details',()=>{
  assert.throws(()=>createOutlineClient(),failure);
  assert.throws(()=>createOutlineClient(()=>{throw new Error('private details');}),failure);
});

for(const mode of ['error','messageerror','worker exception','invalid payload','send exception'] as const){
  test(`${mode} reports failure and terminates instead of synchronously parsing`,async()=>{
    const worker=new FakeWorker(),client=createOutlineClient(()=>worker);
    worker.throwOnSend=mode==='send exception';const pending=client.request('# 标题');
    if(mode==='error')assert.equal(worker.error(),true);
    if(mode==='messageerror')worker.messageError();
    if(mode==='worker exception')worker.respond({id:1,ok:false});
    if(mode==='invalid payload')worker.respond({id:1,ok:true,headings:[{...entry,to:999}]});
    await assert.rejects(pending,failure);assert.equal(worker.terminated,1);
    await assert.rejects(client.request('# 后续'),failure);assert.equal(worker.sent.length,mode==='send exception'?0:1);
  });
}

test('normalized CRLF positions are accepted and impossible payloads are rejected',async()=>{
  const worker=new FakeWorker(),client=createOutlineClient(()=>worker);
  const pending=client.request('a\r\n# 标题');
  worker.respond({id:1,ok:true,headings:[{...entry,from:2,to:6,line:2}]});
  assert.deepEqual(await pending,[{...entry,from:2,to:6,line:2}]);client.dispose();
});

test('worker entry runs the real parser and converts parse exceptions to a bounded response',async()=>{
  const old=Object.getOwnPropertyDescriptor(globalThis,'self'),messages: any[]=[];
  const scope={onmessage:null as null | ((event: MessageEvent)=>void),postMessage:(message: unknown)=>messages.push(message)};
  Object.defineProperty(globalThis,'self',{value:scope,configurable:true});
  try {
    await import('../src/lib/workbench/creation-outline-worker');
    assert.ok(scope.onmessage);
    scope.onmessage!({data:{id:1,source:'😀\r\n## 第二节'}} as MessageEvent);
    assert.deepEqual(messages[0],{id:1,ok:true,headings:[{level:2,label:'第二节',from:3,to:9,line:2}]});
    scope.onmessage!({data:{id:2,source:null}} as MessageEvent);
    assert.deepEqual(messages[1],{id:2,ok:false});
  } finally {if(old)Object.defineProperty(globalThis,'self',old);else delete (globalThis as any).self;}
});
