import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {createRequire} from 'node:module';
import {formatPlatform} from '../src/lib/platform-format';
const {JSDOM}=createRequire(import.meta.url)('jsdom');

const base=resolve(process.cwd(),'src/components/workbench');
const css=(file:string)=>readFileSync(resolve(base,file),'utf8').replace(/@import\s+url\((['"]?)https:\/\/fonts\.googleapis\.com\/[^)]*\)\s*;/gi,'');
const globalCss=readFileSync(resolve(process.cwd(),'src/app/globals.css'),'utf8');
const visual=['visuals/reader.css','visuals/fidelity.css','visuals/ember.css'].map(css);
const workbench=css('workbench.css'),compare=css('platform-compare.css');
const input='# 一级标题\n\n## 二级标题\n\n正文 **强调**。';
const xHtml=formatPlatform({title:'X 对比标题',body:input,platform:'x_article'}).html;
const wechatHtml=formatPlatform({title:'公众号标题',body:input,platform:'wechat',theme:'klein',cover:'fixture-cover'}).html;

function rgb(value:string){
  const match=/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(value);
  assert.ok(match,`unsupported computed color ${value}`);if(match[4]!==undefined)assert.equal(Number(match[4]),1,`transparent color ${value}`);
  return [Number(match[1]),Number(match[2]),Number(match[3])];
}
function luminance(color:number[]){const linear=color.map(value=>{const s=value/255;return s<=.04045?s/12.92:((s+.055)/1.055)**2.4;});return .2126*linear[0]+.7152*linear[1]+.0722*linear[2];}
function contrast(a:number[],b:number[]){const [hi,lo]=[luminance(a),luminance(b)].sort((x,y)=>y-x);return (hi+.05)/(lo+.05);}

for(const theme of ['light','dark','holo'])for(const order of ['compare-last','workbench-last'])test(`${theme} comparison paper remains readable with ${order}`,()=>{
  const sheets=[globalCss,...visual,...(order==='compare-last'?[workbench,compare]:[compare,workbench])].map(value=>`<style>${value}</style>`).join('');
  // No resource loader is enabled; the Google Fonts @import above is removed.
  const dom=new JSDOM(`<!doctype html><html data-theme="${theme}"><head>${sheets}</head><body><div class="app wb-app theme-${theme}"><dialog class="wb-dialog wb-compare-dialog"><section class="wb-platform-compare"><article class="wb-compare-column"><div id="x-paper" class="wb-compare-paper"><h3 id="outer-title">X 对比标题</h3><div id="x-content" class="wb-compare-content">${xHtml}</div></div></article><article class="wb-compare-column"><div id="wechat-paper" class="wb-compare-paper"><h3>公众号标题</h3><div id="wechat-content" class="wb-compare-content">${wechatHtml}</div></div></article></section></dialog></div></body></html>`,{url:'http://localhost/'});
  try{
    const doc=dom.window.document,paper=doc.getElementById('x-paper')!,background=rgb(dom.window.getComputedStyle(paper).backgroundColor);assert.deepEqual(background,[255,255,255]);
    for(const selector of ['#outer-title','#x-content h1','#x-content h2','#x-content p','#wechat-paper > h3','#wechat-content p']){
      const element=doc.querySelector(selector);assert.ok(element,selector);const color=rgb(dom.window.getComputedStyle(element).color),ratio=contrast(color,background);
      assert.ok(ratio>=4.5,`${theme}/${order} ${selector}: ${ratio.toFixed(2)} contrast`);
    }
    for(const selector of ['#wechat-content h1','#wechat-content h2']){const heading=doc.querySelector(selector)!;assert.ok(heading);const color=rgb(dom.window.getComputedStyle(heading).color);assert.deepEqual(color,[0,47,167],`${theme}/${order} must preserve WeChat's inline Klein blue`);assert.ok(contrast(color,background)>=4.5);}
  }finally{dom.window.close();}
});
