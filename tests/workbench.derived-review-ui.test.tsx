import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {ImportedMaterialsNotice,type DerivedReviewSnapshot} from '../src/components/workbench/ImportedMaterialsNotice';
import type {WBRecord} from '../src/components/workbench/api';

test('derived review consent is cleared when the displayed body, image mapping or revision changes',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
  const record:WBRecord={id:'variant-1',kind:'variants',revision:3,createdAt:'2026-01-01',updatedAt:'2026-01-01',data:{platform:'x_article',editorImport:{requiresMaterials:true,derivedReviewRequired:true}}};
  const mapping={version:1,parts:[{nodeId:'b0',assets:[{id:'asset-a',sha256:'a'}]}]},root=createRoot(dom.window.document.getElementById('root')!);let submitted:DerivedReviewSnapshot|undefined;
  const render=(body='Body A',value:unknown=mapping,revision=3,canConfirm=true)=>root.render(<ImportedMaterialsNotice record={{...record,revision}} reviewContext={{body,xRender:value,canConfirm}} onConfirm={async(_note,snapshot)=>{submitted=snapshot;}} onOpenAssets={()=>{}}/>);
  const checkbox=()=>dom.window.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!,button=()=>[...dom.window.document.querySelectorAll('button')].find(element=>element.textContent==='确认复核当前派生图片')!;
  try{
    await act(async()=>render());await act(async()=>checkbox().click());assert.equal(button().disabled,false);
    await act(async()=>render('Body B',mapping,3,false));assert.equal(checkbox().checked,false);assert.equal(checkbox().disabled,true);assert.equal(button().disabled,true);
    await act(async()=>render());assert.equal(checkbox().checked,false);await act(async()=>checkbox().click());
    await act(async()=>render('Body A',{...mapping,parts:[]},3,true));assert.equal(checkbox().checked,false);await act(async()=>checkbox().click());
    await act(async()=>render('Body A',mapping,4,true));assert.equal(checkbox().checked,false);await act(async()=>checkbox().click());await act(async()=>button().click());
    assert.equal(submitted?.id,'variant-1');assert.equal(submitted?.revision,4);assert.equal(submitted?.body,'Body A');assert.deepEqual(submitted?.xRender,mapping);assert.equal(submitted?.signature,JSON.stringify(['variant-1',4,'Body A',mapping]));
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,descriptor] of original)descriptor?Object.defineProperty(globalThis,key,descriptor):delete (globalThis as any)[key];}
});

test('newly generated X images require an owner review and revision changes re-open it',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
  const mapping={version:1,parts:[]},record:WBRecord={id:'variant-new',kind:'variants',revision:4,createdAt:'2026-01-01',updatedAt:'2026-01-01',data:{platform:'xarticle',body:'body',xRender:mapping}},root=createRoot(dom.window.document.getElementById('root')!);let submitted:DerivedReviewSnapshot|undefined;
  const render=(value:WBRecord)=>root.render(<ImportedMaterialsNotice record={value} reviewContext={{body:'body',xRender:mapping,canConfirm:true}} onConfirm={async(_note,snapshot)=>{submitted=snapshot;}} onOpenAssets={()=>{}}/>);
  try{
    await act(async()=>render(record));assert.match(dom.window.document.body.textContent!,/X 派生图片待人工复核/);
    await act(async()=>dom.window.document.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
    await act(async()=>[...dom.window.document.querySelectorAll('button')].find(button=>button.textContent==='确认复核当前派生图片')!.click());assert.equal(submitted?.id,'variant-new');
    const proof={verification:'explicit-owner-x-render-review/1',recordId:record.id,acknowledgmentRecordRevision:5,reviewedRecordRevision:4,reviewedAt:'today'};
    await act(async()=>render({...record,revision:5,data:{...record.data,xRenderReview:proof}}));assert.equal(dom.window.document.querySelector('input[type=checkbox]'),null);
    await act(async()=>render({...record,revision:6,data:{...record.data,xRenderReview:proof}}));assert.ok(dom.window.document.querySelector('input[type=checkbox]'));
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,descriptor] of original)descriptor?Object.defineProperty(globalThis,key,descriptor):delete (globalThis as any)[key];}
});
