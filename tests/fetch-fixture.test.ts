import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {fetchBlockedPorts,listenFetchFixture} from './helpers/fetch-fixture';

test('representative blocked ports are rejected by Node fetch before any loopback request',async()=>{
  for(const port of [6000,6666,10080]){
    assert.equal(fetchBlockedPorts.has(port),true);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`,{signal:AbortSignal.timeout(500)}),(error:unknown)=>
      error instanceof TypeError&&error.cause instanceof Error&&error.cause.message==='bad port',`port ${port}`);
  }
});

test('a rejected listener is closed and retried before the usable fixture is returned',async()=>{
  let rejectFirst=true;const rejected:number[]=[],server=createServer((_req,res)=>res.end('ok'));
  try{
    const port=await listenFetchFixture(server,{rejectPort:()=>{if(rejectFirst){rejectFirst=false;return true;}return false;},onRejected:port=>rejected.push(port)});
    assert.equal(rejected.length,1);assert.equal(fetchBlockedPorts.has(port),false);assert.equal(await(await fetch(`http://127.0.0.1:${port}/`)).text(),'ok');
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('exhaustion reports only numeric ports and leaves no listener open',async()=>{
  const server=createServer();
  await assert.rejects(listenFetchFixture(server,{maxAttempts:2,rejectPort:()=>true}),/exhausted 2 attempts; rejected ports: \d+,\d+/);
  assert.equal(server.listening,false);
});
