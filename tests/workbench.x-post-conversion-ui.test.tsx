import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {XPostConversion} from '../src/components/workbench/XPostConversion';

test('conversion is previewed before applying and stale proposals cannot overwrite edits',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),original=new Map<string,PropertyDescriptor|undefined>();
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator,React,IS_REACT_ACT_ENVIRONMENT:true})){original.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
  Object.assign(dom.window.HTMLDialogElement.prototype,{showModal(){},close(){}});
  const root=createRoot(dom.window.document.getElementById('root')!);let applied:string[]=[];
  const render=(body:string)=>root.render(<XPostConversion body={body} platform="x_post" disabled={false} onApply={(before,after)=>{applied=[before,after];return true;}}/>);
  const button=(text:string)=>[...dom.window.document.querySelectorAll('button')].find(item=>item.textContent===text)!;
  try{
    await act(async()=>render('# 原标题\n\n**原文**'));await act(async()=>button('预览转为 X 纯文本').click());
    assert.deepEqual(applied,[]);assert.equal(dom.window.document.querySelector('textarea')!.value,'原标题\n\n原文');
    await act(async()=>render('# 已修改'));assert.equal(button('采用转换结果').disabled,true);assert.match(dom.window.document.body.textContent!,/正文或平台在预览后发生变化/);
    await act(async()=>button('取消').click());await act(async()=>button('预览转为 X 纯文本').click());await act(async()=>button('采用转换结果').click());
    assert.deepEqual(applied,['# 已修改','已修改']);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,descriptor] of original)descriptor?Object.defineProperty(globalThis,key,descriptor):delete (globalThis as any)[key];}
});
