import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn,type ChildProcess} from 'node:child_process';
import {build} from 'esbuild';
import {fetchBlockedPorts} from './helpers/fetch-fixture';

const browser=process.env.WB_TEST_CHROME||['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(existsSync);
test('real browser navigates live synthetic headings with actual theme CSS',{skip:!browser?'Chromium unavailable':false,timeout:120000},async()=>{
  const dir=mkdtempSync(join(tmpdir(),'wb-outline-browser-'));
  let server:ChildProcess|undefined,chrome:ChildProcess|undefined,debugPort='';
  try{
    const root=process.cwd(),base=resolve(root,'src/components/workbench');
    const files=['src/app/globals.css','src/components/workbench/visuals/reader.css','src/components/workbench/visuals/fidelity.css','src/components/workbench/visuals/ember.css','src/components/workbench/workbench.css','src/components/workbench/creation-chrome.css'];
    const css=files.map(file=>readFileSync(resolve(root,file),'utf8').replace(/@import\s+url\([^)]*\)\s*;/gi,'')).join('\n');
    const entry=`import React,{useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {EditorView} from '@codemirror/view';
import {DocumentOutline} from './src/components/workbench/DocumentOutline';
import {MarkdownEditor} from './src/lib/vendor/x-editor/MarkdownEditor';
import {createOutlineClient} from './src/lib/workbench/creation-outline-client';
function App(){const [body,setBody]=useState('# 重复\\n\\n正文 😀\\n\\n## 重复\\n\\n~~~md\\n# 伪标题\\n~~~');const editor=useRef(null);useEffect(()=>{setTimeout(()=>{const view=EditorView.findFromDOM(document.querySelector('.cm-content'));view.contentDOM.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true,data:''}));const compositionBlocked=!editor.current.focusRange(0,0,view.state.doc.toString());view.contentDOM.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:''}));const staleSource=view.state.doc.toString();view.dispatch({changes:{from:view.state.doc.length,insert:'\\n\\n## 未保存标题'}});const staleAllowed=editor.current.focusRange(0,0,staleSource);setTimeout(()=>{document.querySelector('summary').click();const waitOutline=()=>{const buttons=[...document.querySelectorAll('.wb-document-outline button')],before=view.state.doc.toString();if(buttons.length<3){if(document.querySelector('.wb-document-outline [role=alert]'))parent.postMessage({error:document.querySelector('.wb-document-outline [role=alert]').textContent+' '+(window.__workerError||'')},'*');else setTimeout(waitOutline,50);return;}buttons[1].click();const sel=view.state.selection.main,target=view.state.sliceDoc(sel.from,sel.from+5),empty=sel.empty,labelColor=getComputedStyle(buttons[1]).color;const worker=createOutlineClient(),long=Array.from({length:5000},(_,i)=>'长文段落 '+i+'\\n\\n内容\\n\\n').join('')+'# 末尾标题';let mainThreadTick=false;setTimeout(()=>mainThreadTick=true,0);worker.request(long).then(outline=>{worker.dispose();parent.postMessage({longLength:long.length,longLast:outline.at(-1)?.label,mainThreadTick,count:buttons.length,last:buttons[2].textContent,target,empty,staleAllowed,compositionBlocked,before,after:view.state.doc.toString(),focused:document.activeElement===view.contentDOM,labelColor,width:innerWidth,overflow:document.documentElement.scrollWidth>innerWidth},'*');},error=>parent.postMessage({error:String(error)},'*'));};setTimeout(waitOutline,50);},50)},50)},[]);return <><DocumentOutline body={body} onNavigate={(from,to,source)=>editor.current.focusRange(from,from,source)}/><MarkdownEditor ref={editor} value={body} onChange={setBody} theme={document.documentElement.dataset.theme==='light'?'light':'dark'} onImage={()=>{}}/></>}
createRoot(document.getElementById('mount')).render(<App/>);`;
    await build({entryPoints:[resolve(root,'src/lib/workbench/creation-outline-worker.ts')],bundle:true,platform:'browser',conditions:['worker'],format:'esm',outfile:join(dir,'fixture-worker.js'),logLevel:'silent'});
    // Production Next.js emits this module URL; the isolated esbuild fixture points
    // the same client and worker protocol at the separately bundled local worker.
    await build({stdin:{contents:entry,resolveDir:root,sourcefile:'fixture.tsx',loader:'tsx'},alias:{'@':resolve(root,'src')},bundle:true,platform:'browser',format:'iife',jsx:'automatic',outfile:join(dir,'fixture.js'),logLevel:'silent',plugins:[{name:'fixture-worker-url',setup(build){build.onLoad({filter:/creation-outline-client\.ts$/},args=>({contents:readFileSync(args.path,'utf8').replace("new URL('./creation-outline-worker.ts', import.meta.url)","new URL('./fixture-worker.js', location.href)").replace('event.preventDefault(); fail();',"(window as any).__workerError=event.message;event.preventDefault(); fail();").replace("if (value.ok !== true || !validHeadings(value.headings, pending.length)) {fail(); return;}","if (value.ok !== true || !validHeadings(value.headings, pending.length)) {(window as any).__workerError=JSON.stringify(value);fail(); return;}"),loader:'ts'}));}}]});
    const portFile=join(dir,'port');
    const serverCode=`const http=require('http'),fs=require('fs'),path=require('path'),root=${JSON.stringify(dir)};const {listenFetchFixture}=require(${JSON.stringify(resolve(root,'tests/helpers/fetch-fixture.ts'))});const server=http.createServer((req,res)=>{const name=path.basename(new URL(req.url,'http://localhost').pathname);fs.appendFileSync(${JSON.stringify(portFile+'-req')},name+'\\n');if(!/^[a-z0-9.-]+\.(?:html|js)$/.test(name)){res.writeHead(404).end();return;}try{const body=fs.readFileSync(path.join(root,name));res.writeHead(200,{'content-type':name.endsWith('.js')?'text/javascript':'text/html; charset=utf-8'}).end(body);}catch{res.writeHead(404).end();}});listenFetchFixture(server).then(port=>fs.writeFileSync(${JSON.stringify(portFile)},String(port))).catch(error=>{fs.writeFileSync(${JSON.stringify(portFile+'-error')},error.message);process.exitCode=1;});`;
    server=spawn(process.execPath,['--import','tsx','-e',serverCode],{stdio:'ignore',windowsHide:true});
    for(let n=0;n<100&&!existsSync(portFile);n++)await new Promise(resolve=>setTimeout(resolve,50));
    assert.ok(existsSync(portFile),'fixture HTTP server did not start'+(existsSync(portFile+'-error')?': '+readFileSync(portFile+'-error','utf8'):''));const port=readFileSync(portFile,'utf8');
    const rejectedDebugPorts:number[]=[];
    for(let attempt=0;attempt<16;attempt++){
      const profile=join(dir,`chrome-profile-${attempt}`),debugFile=join(profile,'DevToolsActivePort');
      chrome=spawn(browser!,['--headless=new','--disable-gpu','--no-sandbox','--disable-extensions','--no-first-run','--remote-debugging-port=0',`--user-data-dir=${profile}`,'--window-size=1200,1000','about:blank'],{stdio:'ignore',windowsHide:true});
      for(let n=0;n<100&&!existsSync(debugFile)&&chrome.exitCode===null;n++)await new Promise(resolve=>setTimeout(resolve,50));
      assert.ok(existsSync(debugFile),'Chrome debugging endpoint did not start');debugPort=readFileSync(debugFile,'utf8').split('\n')[0];
      if(!fetchBlockedPorts.has(Number(debugPort)))break;
      rejectedDebugPorts.push(Number(debugPort));
      const exited=new Promise<void>(resolve=>{if(chrome!.exitCode!==null)resolve();else chrome!.once('exit',()=>resolve());});chrome.kill();await exited;chrome=undefined;debugPort='';
    }
    assert.ok(debugPort,`Chrome debugging port retries exhausted; rejected ports: ${rejectedDebugPorts.join(',')}`);
    for(const [theme,width] of [['light',1100],['dark',1100],['holo',1100],['holo',390]] as const){
      const html=`<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><style>${css}</style></head><body><div class="app wb-app theme-${theme}"><main class="wb-creation"><section class="wb-writing-area"><div id="mount"></div></section></main></div><pre id="result">pending</pre><script src="fixture.js"></script></body></html>`;
      const child=join(dir,`${theme}-${width}-child.html`);writeFileSync(child,html); const file=join(dir,`${theme}-${width}.html`);writeFileSync(file,`<!doctype html><meta charset="utf-8"><pre id="result">pending</pre><script>addEventListener("message",event=>document.querySelector("#result").textContent=JSON.stringify(event.data))</script><iframe style="width:${width}px;height:850px;border:0" src="${theme}-${width}-child.html"></iframe>`);
      const target=await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(`http://127.0.0.1:${port}/${theme}-${width}.html`)}`,{method:'PUT'})).json() as {id:string;webSocketDebuggerUrl:string};
      const socket=new WebSocket(target.webSocketDebuggerUrl);await new Promise<void>((resolve,reject)=>{socket.onopen=()=>resolve();socket.onerror=()=>reject(new Error('Chrome debugging connection failed'));});
      let id=0;const pending=new Map<number,(result:any)=>void>();socket.onmessage=event=>{const message=JSON.parse(String(event.data));if(message.id&&pending.has(message.id)){pending.get(message.id)!(message);pending.delete(message.id);}};
      const evaluate=()=>new Promise<string>((resolve,reject)=>{const requestId=++id;pending.set(requestId,message=>message.error?reject(new Error(JSON.stringify(message.error))):resolve(message.result.result.value));socket.send(JSON.stringify({id:requestId,method:'Runtime.evaluate',params:{expression:"document.querySelector('#result')?.textContent || 'pending'",returnByValue:true}}));});
      let result='pending';for(let n=0;n<100&&result==='pending';n++){await new Promise(resolve=>setTimeout(resolve,100));result=await evaluate();}
      socket.close();await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`);
      assert.notEqual(result,'pending',`${theme}: worker did not finish`);const data=JSON.parse(result);
      assert.ok(!data.error,`${theme}: ${data.error}; requests=${existsSync(portFile+'-req')?readFileSync(portFile+'-req','utf8'):'none'}`);assert.ok(data.longLength>70000);assert.equal(data.longLast,'末尾标题');assert.equal(data.mainThreadTick,true);assert.equal(data.width,width,theme);assert.equal(data.count,3,theme);assert.match(data.last,/未保存标题/);assert.equal(data.target,'## 重复');assert.equal(data.empty,true);assert.equal(data.staleAllowed,false);assert.equal(data.compositionBlocked,true);assert.equal(data.before,data.after);assert.equal(data.focused,true);assert.notEqual(data.labelColor,'rgba(0, 0, 0, 0)');assert.equal(data.overflow,false,`${theme} ${width}`);
    }
  }finally{
    server?.kill();
    if(chrome){
      const exited=new Promise<void>(resolve=>{if(chrome!.exitCode!==null)resolve();else chrome!.once('exit',()=>resolve());});
      try{const version=await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json() as {webSocketDebuggerUrl:string};const socket=new WebSocket(version.webSocketDebuggerUrl);await new Promise<void>((resolve,reject)=>{socket.onopen=()=>resolve();socket.onerror=()=>reject(new Error('Chrome close connection failed'));});socket.send(JSON.stringify({id:1,method:'Browser.close'}));}catch{chrome.kill();}
      await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,5000))]);
    }
    rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
});
