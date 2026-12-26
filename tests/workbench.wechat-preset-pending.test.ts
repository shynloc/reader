import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {JSDOM}=createRequire(import.meta.url)('jsdom');
import {beginOwnerPending,clearOwnerPendingMismatch,markOwnerPendingMismatch,readOwnerPending,removeOwnerPending,type CreateAttempt} from '../src/lib/workbench/wechat-preset-pending';

const attempt=(ownerId:string,key:string,name:string):CreateAttempt=>({ownerId,key,data:{name,platform:'wechat',theme:'klein',typography:null}});
test('pending creation stays private to its owner and exact key, including the legacy migration',()=>{
  const dom=new JSDOM('',{url:'http://localhost/'}),storage=dom.window.sessionStorage,a=attempt('owner-a','11111111-1111-1111-1111-111111111111','A private'),b=attempt('owner-b','22222222-2222-2222-2222-222222222222','B private');
  try{
    storage.setItem('reader-workbench-wechat-preset-pending-v1',JSON.stringify(a));assert.equal(readOwnerPending(storage,'owner-b'),null);assert.equal(storage.length,1);
    beginOwnerPending(storage,b);assert.deepEqual(readOwnerPending(storage,'owner-b'),b);assert.deepEqual(readOwnerPending(storage,'owner-a'),a);assert.equal(storage.length,2);
    assert.equal(removeOwnerPending(storage,{...a,key:b.key}),false);assert.deepEqual(readOwnerPending(storage,'owner-a'),a);assert.equal(removeOwnerPending(storage,b),true);assert.deepEqual(readOwnerPending(storage,'owner-a'),a);
    assert.throws(()=>beginOwnerPending(storage,{...a,key:b.key}),/已有待核对/);assert.deepEqual(readOwnerPending(storage,'owner-a'),a);
  }finally{dom.window.close();}
});
test('unreadable storage fails closed before a pending intent is overwritten',()=>{
  const storage={getItem(){throw new Error('storage blocked');},setItem(){throw new Error('unexpected write');},removeItem(){throw new Error('unexpected delete');}} as unknown as Storage;
  const value=attempt('owner-a','11111111-1111-1111-1111-111111111111','A private');assert.throws(()=>readOwnerPending(storage,'owner-a'),/storage blocked/);assert.throws(()=>beginOwnerPending(storage,value),/storage blocked/);assert.throws(()=>removeOwnerPending(storage,value),/storage blocked/);
});
test('an older request that no longer satisfies current typography validation can still be reviewed',()=>{
  const dom=new JSDOM('',{url:'http://localhost/'}),value:CreateAttempt={ownerId:'owner-a',key:'11111111-1111-1111-1111-111111111111',data:{name:'Older layout',platform:'wechat',theme:'retired-theme',typography:{size:'retired-value'}}};
  try{beginOwnerPending(dom.window.sessionStorage,value);assert.deepEqual(readOwnerPending(dom.window.sessionStorage,'owner-a'),value);assert.equal(removeOwnerPending(dom.window.sessionStorage,value),true);}finally{dom.window.close();}
});
test('a newer identity-mismatch fence prevents an earlier confirmation from clearing the request',()=>{
  const dom=new JSDOM('',{url:'http://localhost/'}),value=attempt('owner-a','33333333-3333-3333-3333-333333333333','A private');
  try{beginOwnerPending(dom.window.sessionStorage,value);markOwnerPendingMismatch(dom.window.sessionStorage,value);assert.equal(removeOwnerPending(dom.window.sessionStorage,value),false);assert.equal(readOwnerPending(dom.window.sessionStorage,'owner-a')?.identityMismatch,true);clearOwnerPendingMismatch(dom.window.sessionStorage,value);assert.equal(removeOwnerPending(dom.window.sessionStorage,value),true);}finally{dom.window.close();}
});
