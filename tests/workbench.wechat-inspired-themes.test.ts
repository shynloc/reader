import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {formatPlatform,safeMarkdown,wechatHTML} from '../src/lib/platform-format';
import {isInspiredWechatTheme,isWechatTheme,wechatThemes} from '../src/lib/wechat-themes';
const {JSDOM}=createRequire(__filename)('jsdom') as {JSDOM:new(html:string)=>{window:{document:Document}}};

const body='# 标题\n\n正文 **强调** [链接](https://example.test)\n\n> 引用\n\n- 列表\n\n![图片](/api/workbench/assets/asset-00000000-0000-4000-8000-000000000000)';
const goldens={
  'red-white-v1':'3d0ebe8f9fae43018d0359beb609c2d2f6364fec0eff6149abc4896b72e56878',
  'graphite-v1':'a280f515802894ed75a3351e16182ebe1c5d7e8b5cb4f5aa59fa11be00461896',
  'warm-orange-v1':'89a51d956989713b033b84896ec9cdf017740d18e0af6bba5feec2772d54f917',
};
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const luminance=(hex:string)=>{const values=hex.match(/[0-9a-f]{2}/gi)!.map(part=>parseInt(part,16)/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);return 0.2126*values[0]+0.7152*values[1]+0.0722*values[2];};
const contrast=(a:string,b:string)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05);};

test('versioned inspired themes are registered once and retain exact fixed output',()=>{
  assert.equal(new Set(wechatThemes.map(theme=>theme.id)).size,wechatThemes.length);
  for(const [theme,expected] of Object.entries(goldens)){
    assert.equal(isWechatTheme(theme),true);assert.equal(isInspiredWechatTheme(theme),true);
    assert.equal(digest(wechatHTML(body,theme)),expected);
    assert.equal(formatPlatform({title:'标题',body,platform:'wechat',theme}).plain,body);
  }
  assert.equal(isWechatTheme('red-white-v2'),false);assert.equal(isInspiredWechatTheme('editorial'),false);
  const unknown=formatPlatform({title:'标题',body,platform:'wechat',theme:'red-white-v2'});
  assert.equal(unknown.html,wechatHTML(body,'editorial'));assert.ok(unknown.issues.some(issue=>issue.code==='unknown_wechat_theme'&&issue.severity==='warning'));
});

test('inspired profiles keep readable text and inline supported Markdown without accepting source styles',()=>{
  const profiles=[['red-white-v1','#FFFCFA','#3E3335','#292328','#A12937','#F8F0EE'],['graphite-v1','#FFFFFF','#343940','#1A2028','#3B4654','#F3F5F7'],['warm-orange-v1','#FFFCF6','#3D3330','#362823','#973B16','#FFF0D7']];
  const extra='\n\n#### 四级\n\n| 列 | 值 |\n| --- | --- |\n| 甲 | 乙 |\n\n'+String.fromCharCode(96).repeat(3)+'js\nconst x=1\n'+String.fromCharCode(96).repeat(3)+'\n\n<p style="position:fixed;color:red" onclick="bad()">安全文本</p>';
  for(const [theme,paper,text,heading,accent,surface] of profiles){
    for(const color of [text,heading,accent])assert.ok(contrast(color,paper)>=4.5,`${theme} ${color} on ${paper}`);
    assert.ok(contrast(text,surface)>=4.5,`${theme} quote`);
    const html=wechatHTML(body+extra,theme,{fontPreset:'serif',size:18,lineHeight:1.75,paragraphGap:24,letterSpacing:0.8});
    assert.match(html,new RegExp(`background-color:${paper}`));assert.match(html,/font-size:18px;line-height:1.75;letter-spacing:0.8px/);
    assert.match(html,/<h4 style="[^\"]+">四级<\/h4>/);assert.match(html,/<table style=/);assert.match(html,/<pre style=/);assert.match(html,/<img [^>]*style=/);
    assert.match(html,/安全文本/);assert.doesNotMatch(html,/position:fixed|onclick|bad\(\)/);
  }
});

test('inspired styles preserve quoted greater-than signs, entities and mixed image and link attributes',()=>{
  const input='![a>b & "引号"](https://example.test/image.png "题>目 & 字")\n\n'
    +'<img title="甲&gt;乙 &amp; &quot;引号&quot;" alt="图 > &amp; 字" src="https://example.test/a>b.png?x=1&amp;y=2" onclick="bad()">\n\n'
    +'<a title="提示 > &amp; 更多" href="https://example.test/x>y?x=1&amp;y=2" style="position:fixed">链接 &amp; 内容</a>\n\n'
    +'<section title="属性里的 <img src=\'https://example.test/phantom\'> 不是真实图片">内容</section>';
  const expected=new JSDOM(safeMarkdown(input)).window.document.body;
  assert.equal(expected.querySelectorAll('img').length,2);
  assert.equal(expected.querySelectorAll('img')[0].getAttribute('alt'),'a>b & "引号"');
  assert.equal(expected.querySelectorAll('img')[1].getAttribute('src'),'https://example.test/a>b.png?x=1&y=2');
  assert.equal(expected.querySelector('a')!.getAttribute('href'),'https://example.test/x>y?x=1&y=2');
  for(const theme of Object.keys(goldens)){
    const actual=new JSDOM(wechatHTML(input,theme)).window.document.body.querySelector('section')!;
    assert.equal(actual.querySelectorAll('img').length,2);
    assert.ok(actual.querySelectorAll('img')[0].getAttribute('style')?.includes('max-width:100%'));
    assert.ok(actual.querySelector('a')!.getAttribute('style')?.includes('text-decoration:underline'));
    for(const element of actual.querySelectorAll('[style]'))element.removeAttribute('style');
    assert.equal(actual.innerHTML,expected.innerHTML,`${theme} preserves sanitized content and attributes`);
    assert.doesNotMatch(actual.innerHTML,/onclick|position:fixed|bad\(\)/);
  }
});
