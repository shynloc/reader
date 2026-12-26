import {test} from 'node:test';
import assert from 'node:assert/strict';
import {convertXPost,hasPostMarkdown} from '../src/lib/workbench/x-post-conversion';
import {formatPlatform} from '../src/lib/platform-format';

test('X conversion preserves information while flattening Markdown and warns about table and code',()=>{
  const source=['# 标题','','这是 **重点**，见 [资料](https://example.com/a)。','','| 设备 | 价格 |','| --- | --- |','| 甲 | 10 |','','```bash','echo hello','```'].join('\n');
  const result=convertXPost(source,'x_post');
  assert.equal(result.body,'标题\n\n这是 重点，见 资料 (https://example.com/a)。\n\n设备：甲；价格：10\n\necho hello');
  assert.ok(result.notes.some(note=>note.includes('表格')));assert.ok(result.notes.some(note=>note.includes('代码块')));
  assert.ok(hasPostMarkdown(source));assert.equal(hasPostMarkdown(result.body),false);
  assert.ok(formatPlatform({platform:'x_post',title:'',body:source}).issues.some(issue=>issue.code==='x_post_markdown'));
  assert.equal(formatPlatform({platform:'x_post',title:'',body:'一个链接 https://example.com'}).issues.some(issue=>issue.code==='x_post_markdown'),false);
});

test('thread proposals use X weighted length, preserve URLs and explicit post boundaries',()=>{
  const link='https://example.com/'+('a'.repeat(400));
  const source='甲'.repeat(180)+' '+link+' 乙'.repeat(100)+'\n\n---\n\n明确的下一条';
  const proposed=convertXPost(source,'x_thread').body;
  const result=formatPlatform({platform:'x_thread',title:'',body:proposed});
  assert.ok(result.posts!.length>=3);assert.ok(result.posts!.every(post=>post.valid));
  assert.ok(result.posts!.some(post=>post.text.includes(link)));assert.ok(result.posts!.at(-1)!.text.includes('明确的下一条'));
});

test('image and unsupported content are retained for explicit review',()=>{
  const input='![图](https://example.com/a.png)\n\n<div>原始 HTML</div>\n\n| 表头 |\n| --- |';
  const result=convertXPost(input,'x_post');
  assert.ok(result.body.includes('![图](https://example.com/a.png)'));assert.ok(result.body.includes('<div>原始 HTML</div>'));assert.ok(result.body.includes('表头'));
  assert.ok(result.notes.some(note=>note.includes('图片')));assert.ok(result.notes.some(note=>note.includes('人工检查')));
  assert.ok(formatPlatform({platform:'x_post',title:'',body:result.body}).issues.some(issue=>issue.severity==='error'&&issue.message.includes('图片')));
  const reference=convertXPost('![图][pic]\n\n[pic]: https://example.com/ref.png','x_post');
  assert.match(reference.body,/https:\/\/example.com\/ref.png/);
  assert.ok(formatPlatform({platform:'x_post',title:'',body:reference.body}).issues.some(issue=>issue.severity==='error'&&issue.message.includes('图片')));
});
