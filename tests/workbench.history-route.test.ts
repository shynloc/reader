import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createGuardedHistory,type HistoryPosition} from '../src/lib/workbench/history-route';

const position=(index:number,url='/page-'+index):HistoryPosition=>({index,url,state:{fixtureIndex:index}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function deferred(){let resolve!:()=>void,reject!:(error:unknown)=>void;const promise=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
function fixture(guard:()=>Promise<void>=async()=>{}){const moves:number[]=[],replacements:unknown[]=[],commits:HistoryPosition[]=[],errors:unknown[]=[];const route=createGuardedHistory({initial:position(3),go:delta=>{moves.push(delta);},replace:(state,url)=>{replacements.push({state,url});},guard,commit:next=>{commits.push(next);},onError:error=>{errors.push(error);}});return {route,moves,replacements,commits,errors};}

test('Back restores the actual current entry before saving and commits only on the target event',async()=>{
 const saving=deferred();let checks=0;const f=fixture(async()=>{checks++;await saving.promise;});
 f.route.handlePop(position(2));assert.deepEqual(f.moves,[1]);assert.equal(checks,0);assert.equal(f.route.pending,true);assert.equal(f.route.current.index,3);
 f.route.handlePop(position(3));await tick();assert.equal(checks,1);assert.deepEqual(f.moves,[1]);saving.resolve();await tick();assert.deepEqual(f.moves,[1,-1]);assert.equal(f.commits.length,0);
 f.route.handlePop(position(2));assert.equal(f.route.pending,false);assert.deepEqual(f.commits,[position(2)]);assert.equal(f.route.current.index,2);
});

test('guard failure keeps the restored entry and reports the actual failure',async()=>{
 const failure=new Error('fixture save conflict'),f=fixture(async()=>{throw failure;});f.route.handlePop(position(1));f.route.handlePop(position(3));await tick();assert.deepEqual(f.moves,[2]);assert.deepEqual(f.errors,[failure]);assert.equal(f.commits.length,0);assert.equal(f.route.current.index,3);assert.equal(f.route.pending,false);
});

test('repeated Back during restoration preserves the first destination',async()=>{
 const f=fixture();f.route.handlePop(position(2));f.route.handlePop(position(1));assert.deepEqual(f.moves,[1,2]);f.route.handlePop(position(3));await tick();assert.deepEqual(f.moves,[1,2,-1]);f.route.handlePop(position(2));assert.deepEqual(f.commits,[position(2)]);
});

test('a Back during saving requires restoration and another sequential check',async()=>{
 const first=deferred();let checks=0;const f=fixture(async()=>{checks++;if(checks===1)await first.promise;});f.route.handlePop(position(2));f.route.handlePop(position(3));await tick();assert.equal(checks,1);
 f.route.handlePop(position(1));first.resolve();await tick();assert.equal(checks,1);assert.deepEqual(f.moves,[1,2]);assert.equal(f.errors.length,0);
 f.route.handlePop(position(3));await tick();assert.equal(checks,2);assert.deepEqual(f.moves,[1,2,-1]);f.route.handlePop(position(2));assert.equal(f.commits[0].index,2);
});

test('failure while the browser has moved away waits until restoration before reporting',async()=>{
 const saving=deferred(),failure=new Error('fixture offline'),f=fixture(()=>saving.promise);f.route.handlePop(position(2));f.route.handlePop(position(3));await tick();f.route.handlePop(position(1));saving.reject(failure);await tick();assert.equal(f.errors.length,0);assert.equal(f.route.pending,true);
 f.route.handlePop(position(3));assert.deepEqual(f.errors,[failure]);assert.equal(f.route.pending,false);assert.equal(f.commits.length,0);
});

test('unknown indices use replace without guessing a go distance',async()=>{
 const saving=deferred(),f=fixture(()=>saving.promise),target={url:'/unknown',state:{foreign:true},index:null};f.route.handlePop(target);assert.deepEqual(f.moves,[]);assert.deepEqual(f.replacements,[{state:position(3).state,url:position(3).url}]);saving.resolve();await tick();assert.equal(f.moves.length,0);assert.deepEqual(f.commits,[{url:'/unknown',state:{foreign:true,readerWorkbenchIndex:3},index:3}]);assert.deepEqual(f.replacements.at(-1),{state:{foreign:true,readerWorkbenchIndex:3},url:'/unknown'});
});

test('unknown-index rejection leaves the original URL and never commits',async()=>{
 const failure=new Error('fixture refused'),f=fixture(async()=>{throw failure;});f.route.handlePop({url:'/unknown',state:{},index:null});await tick();assert.deepEqual(f.moves,[]);assert.deepEqual(f.errors,[failure]);assert.equal(f.route.current.url,'/page-3');assert.equal(f.commits.length,0);
});

test('same-index URL changes never call go zero and preserve the chosen target',async()=>{
 const f=fixture();f.route.handlePop(position(3,'/same-entry'));await tick();assert.deepEqual(f.moves,[]);assert.equal(f.commits[0].url,'/same-entry');
});

test('normal pushes update the current position only when no pop is pending',async()=>{
 const f=fixture();f.route.setCurrent(position(4));assert.equal(f.route.current.index,4);f.route.handlePop(position(3));f.route.setCurrent(position(10));assert.equal(f.route.current.index,4);f.route.handlePop(position(4));await tick();f.route.handlePop(position(3));assert.equal(f.route.current.index,3);
 const exposed=f.route.current;exposed.url='/mutated';exposed.state.extra=true;assert.equal(f.route.current.url,'/page-3');assert.equal(f.route.current.state.extra,undefined);
});

test('current is updated and pending is clear before commit callbacks run',async()=>{
 const observations:unknown[]=[];const route=createGuardedHistory({initial:position(3),go:()=>{},replace:()=>{},guard:async()=>{},commit:next=>{observations.push({next,current:route.current,pending:route.pending});},onError:()=>{}});
 route.handlePop(position(2));route.handlePop(position(3));await tick();route.handlePop(position(2));assert.deepEqual(observations,[{next:position(2),current:position(2),pending:false}]);
});

test('duplicate restored events do not launch more checks while target navigation is pending',async()=>{
 let checks=0;const f=fixture(async()=>{checks++;});f.route.handlePop(position(2));f.route.handlePop(position(3));await tick();assert.equal(checks,1);f.route.handlePop(position(3));await tick();assert.equal(checks,1);assert.deepEqual(f.moves,[1,-1]);f.route.handlePop(position(2));assert.equal(f.commits.length,1);
});
