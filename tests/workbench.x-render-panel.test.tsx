import {test} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {XRenderPanel} from '../src/components/workbench/XRenderPanel';
import {convert} from '../src/lib/vendor/x-editor/convert';
import {sha256} from '../src/lib/vendor/x-editor/types';

test('X image preview stops using derived images as soon as the Markdown changes',async()=>{
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),previous={window:globalThis.window,document:globalThis.document,navigator:globalThis.navigator};
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,navigator:dom.window.navigator}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true;
  const body='```js\nconst a = 1\n```',conversion=convert(body),node=conversion.nodes.find(node=>node.kind==='render')!,value={version:1,converterVersion:conversion.converterVersion,targetProfileVersion:conversion.targetProfileVersion,bodySha256:await sha256(body),parts:[{nodeId:node.id,assets:[{id:'asset-11111111-1111-1111-1111-111111111111',sha256:'a'.repeat(64)}]}]},root=createRoot(dom.window.document.getElementById('root')!);
  try{
    await act(async()=>{root.render(<XRenderPanel body={body} value={value} disabled={false} busy={false} onGenerate={()=>{}}/>);await new Promise(resolve=>setTimeout(resolve,20));});assert.equal(dom.window.document.querySelectorAll('img').length,1);
    await act(async()=>{root.render(<XRenderPanel body={body+'\n\nChanged'} value={value} disabled={false} busy={false} onGenerate={()=>{}}/>);await new Promise(resolve=>setTimeout(resolve,20));});assert.equal(dom.window.document.querySelectorAll('img').length,0);assert.match(dom.window.document.body.textContent!,/正文.*改变|正在核对/);
  }finally{await act(async()=>root.unmount());dom.window.close();for(const [key,value] of Object.entries(previous))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;}
});
