import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import ts from 'typescript';

const browser=process.env.WB_TEST_CHROME||[
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome'
].find(existsSync);

test('real browser measures table header using the same weight as drawing and keeps every character',{skip:!browser?'Set WB_TEST_CHROME to an installed Chromium browser':false,timeout:60000},()=>{
  const dir=mkdtempSync(join(tmpdir(),'wb-font-test-'));
  try{
    const original=readFileSync(resolve('src/lib/vendor/x-editor/renderNode.ts'),'utf8').replace(/^import type .*;\r?\n/m,'').replace(/\bexport /g,'');
    const js=ts.transpileModule(original,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText;
    const html=`<!doctype html><meta charset="utf-8"><body><pre id="result">pending</pre><script>${js}
(async()=>{
  const out=document.getElementById('result');try{
    const ctx=document.createElement('canvas').getContext('2d'),regular='16px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',bold='600 '+regular,max=312;
    let input='';for(let i=1;i<100;i++){const candidate='c'.repeat(i);ctx.font=regular;const normal=ctx.measureText(candidate).width;ctx.font=bold;const heavy=ctx.measureText(candidate).width;if(normal<=max&&heavy>max){input=candidate;break;}}
    if(!input)throw Error('Browser font has no suitable regular-versus-semibold overflow fixture');
    const normalWidth=(()=>{ctx.font=regular;return ctx.measureText(input).width;})(),boldWidth=(()=>{ctx.font=bold;return ctx.measureText(input).width;})();
    const draws=[],original=CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText=function(value,x,y,...rest){if(x===36&&this.font.startsWith('600'))draws.push({value,width:this.measureText(value).width,font:this.font});return original.call(this,value,x,y,...rest);};
    const source='| '+input+' | other |',rows=[[input,'other'],['body','tail']],parts=await renderXNode({kind:'render',id:'b1',renderKind:'table',source,line:1,from:0,to:source.length,rows});
    out.textContent=JSON.stringify({normalWidth,boldWidth,max,input,draws,source:parts[0].source,row:rows[0][0],pngType:parts[0].blob.type});
  }catch(error){out.textContent=JSON.stringify({error:String(error&&error.stack||error)});}
})();</script></body>`;
    const file=join(dir,'test.html');writeFileSync(file,html);
    const result=spawnSync(browser!,['--headless=new','--disable-gpu','--no-sandbox','--disable-extensions','--no-first-run',`--user-data-dir=${join(dir,'profile')}`,'--virtual-time-budget=5000','--dump-dom',`file:///${file.replace(/\\/g,'/')}`],{encoding:'utf8',timeout:50000,maxBuffer:1024*1024,windowsHide:true});
    assert.equal(result.status,0,result.error?.message||result.stderr);const match=result.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/);assert.ok(match,`Missing browser result: ${result.stdout}`);
    const data=JSON.parse(match[1].replaceAll('&quot;','"').replaceAll('&amp;','&').replaceAll('&lt;','<').replaceAll('&gt;','>'));assert.ok(!data.error,data.error);assert.ok(data.normalWidth<=data.max&&data.boldWidth>data.max);assert.ok(data.draws.length>1);assert.ok(data.draws.every((draw:{width:number})=>draw.width<=data.max));assert.equal(data.draws.map((draw:{value:string})=>draw.value).join(''),data.input);assert.equal(data.row,data.input);assert.equal(data.source,`| ${data.input} | other |`);assert.equal(data.pngType,'image/png');
  }finally{rmSync(dir,{recursive:true,force:true});}
});
