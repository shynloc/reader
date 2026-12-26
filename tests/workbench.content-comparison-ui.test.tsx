import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createRequire} from 'node:module';

test('content comparison shows original readings and explains blocked comparisons',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [name,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value,configurable:true,writable:true});}
  const req=createRequire(import.meta.url),oldCss=req.extensions['.css'];req.extensions['.css']=()=>{};const {ContentPerformance}=req('../src/components/workbench/ContentPerformance.tsx');
  const metric=(id:string,date:string,value:number)=>({id,data:{accountId:'fixture',taskId:'task',asOf:date,period:'发布以来',scope:'单条',values:{views:value},metricLevels:{views:'content'},metricUnits:{views:'次'}}}),store={accounts:[{id:'fixture',data:{platform:'x',name:'Fixture'}}],tasks:[{id:'task',data:{type:'publish',accountId:'fixture',title:'Fixture'}}],variants:[],projects:[],metrics:[metric('a','2025-01-01',Number.MAX_SAFE_INTEGER+1),metric('b','2025-01-02',5)]};
  const root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>root.render(<ContentPerformance store={store} navigate={()=>{}}/>));assert.match(dom.window.document.body.textContent!,/未核实/);
    const selects=[...dom.window.document.querySelectorAll('.wb-content-comparison select')] as HTMLSelectElement[];assert.equal(selects.length,2);
    await act(async()=>{selects[0].value='a';selects[0].dispatchEvent(new dom.window.Event('change',{bubbles:true}));selects[1].value='a';selects[1].dispatchEvent(new dom.window.Event('change',{bubbles:true}));});
    const section=dom.window.document.querySelector('.wb-content-comparison')!;assert.match(section.textContent!,/起始快照需明确早于对照/);const cells=[...section.querySelectorAll('tbody td')].map(cell=>cell.textContent);assert.deepEqual(cells.slice(1,3),['9007199254740992','9007199254740992']);
    const signed={...metric('signed','2025-01-01',10),data:{...metric('signed','2025-01-01',10).data,metricUnverifiedAfterCreate:true},metricInputVerification:{views:{status:'verified',actorType:'owner',actorId:'fixture-owner',decimalText:'10',issuedRevision:1,accountRevision:1}}};await act(async()=>root.render(<ContentPerformance store={{...store,accounts:[],metrics:[signed]}} navigate={()=>{}}/>));assert.equal(dom.window.document.querySelector('.wb-content-metric .wb-tag')?.textContent,'未核实');
  }finally{await act(async()=>root.unmount());req.extensions['.css']=oldCss;dom.window.close();for(const [name,descriptor]of original)descriptor?Object.defineProperty(globalThis,name,descriptor):delete (globalThis as any)[name];}
});
