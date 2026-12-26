import {test} from 'node:test';
import assert from 'node:assert/strict';
import {dirname,join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {build} from 'esbuild';
import {characterEntities} from 'character-entities';
import {decodeNamedCharacterReference} from 'decode-named-character-reference';
import nextConfig from '../next.config';

const require=createRequire(import.meta.url);
const {JSDOM}=require('jsdom') as {JSDOM: new (html: string) => {window: {document: Document; close: () => void}}};

test('official DOM and worker decoders agree for all named entities and invalid candidates',async()=>{
  const dom=new JSDOM('<!doctype html>'),old=Object.getOwnPropertyDescriptor(globalThis,'document');
  Object.defineProperty(globalThis,'document',{value:dom.window.document,configurable:true});
  try {
    const file=join(dirname(require.resolve('decode-named-character-reference')),'index.dom.js');
    const browser=await import(pathToFileURL(file).href);
    // micromark admits only ASCII alphanumeric names of at most 31 chars;
    // numeric references take a separate decoder path.
    const names=[...Object.keys(characterEntities),'notit','Semi','unknown','ampx',...Object.keys(characterEntities).map(name=>name+'invalid').filter(name=>name.length<=31)];
    for(const name of names)assert.equal(decodeNamedCharacterReference(name),browser.decodeNamedCharacterReference(name),name);
  } finally {dom.window.close();if(old)Object.defineProperty(globalThis,'document',old);else delete (globalThis as any).document;}
});

test('Next webpack alias selects the official worker-safe decoder and browser bundle runs without a DOM',async()=>{
  const config:any={resolve:{alias:{}},module:{rules:[]}};
  const result=(nextConfig.webpack as any)(config,{});
  const target=result.resolve.alias['decode-named-character-reference$'];
  assert.equal(target,require.resolve('decode-named-character-reference'));
  const bundle=await build({entryPoints:[resolve('src/lib/workbench/creation-outline-worker.ts')],bundle:true,platform:'browser',format:'iife',write:false,alias:{'decode-named-character-reference':target},logLevel:'silent'});
  const messages: any[]=[],scope={onmessage:null as null|((event:any)=>void),postMessage:(value:unknown)=>messages.push(value)};
  runInNewContext(bundle.outputFiles[0].text,{self:scope});
  assert.ok(scope.onmessage);
  scope.onmessage!({data:{id:1,source:'# &amp; &NotEqualTilde; &#x1F600; &notit;'}});
  assert.deepEqual(JSON.parse(JSON.stringify(messages[0])),{id:1,ok:true,headings:[{level:1,label:'& ≂̸ 😀 &notit;',from:0,to:41,line:1}]});
});
