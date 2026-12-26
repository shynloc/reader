import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPlatform, safeMarkdown, wechatHTML } from '../../platform-format';

test('preview removes executable HTML and unsafe links',()=>{
  const html=safeMarkdown('<script>alert(1)</script><img src=x onerror="alert(2)">\n\n[bad](javascript:alert%281%29)');
  assert.doesNotMatch(html,/<script|onerror|javascript:/i);
});
test('X counting uses weighted CJK and fixed URL weights',()=>{
  const tooLong=formatPlatform({title:'',body:'中'.repeat(141),platform:'x_post'});
  assert.equal(tooLong.posts?.[0].weightedLength,282);assert.equal(tooLong.posts?.[0].valid,false);
  const url=formatPlatform({title:'',body:'https://example.com/'+('long-path'.repeat(20)),platform:'x_post'});
  assert.equal(url.posts?.[0].weightedLength,23);assert.equal(url.posts?.[0].valid,true);
});
test('thread keeps independent validity and order',()=>{
  const result=formatPlatform({title:'',body:'第一条\n\n---\n\n第二条',platform:'x_thread'});
  assert.deepEqual(result.posts?.map(x=>x.text),['第一条','第二条']);
  assert.equal(result.posts?.every(x=>x.valid),true);
});
test('ordinary X posts cannot leak private image references as plain text',()=>{
  const result=formatPlatform({title:'',body:'图片：/api/workbench/assets/asset-00000000-0000-0000-0000-000000000000',platform:'x_post'});
  assert.ok(result.issues.some(issue=>issue.severity==='error'&&issue.message.includes('附件')));
});
test('WeChat exports controlled inline HTML without trusting source styles',()=>{
  const html=wechatHTML('## 标题\n\n<p style="position:fixed" onclick="alert(1)">正文</p>','klein');
  assert.match(html,/#002FA7/);assert.match(html,/<h2[^>]*style=/);assert.doesNotMatch(html,/position:fixed|onclick/);
});
test('deployed X core produces content state and blocks unresolved rendered code',()=>{
  const good=formatPlatform({title:'真实文章',body:'## 小标题\n\n正文 **重点**。',platform:'x_article'});
  assert.ok((good.request as any)?.content_state.blocks.length>=2);
  const code=formatPlatform({title:'代码',body:'```js\nconsole.log(1)\n```',platform:'x_article'});
  assert.equal(code.request,undefined);assert.ok(code.issues.some(x=>x.message.includes('图片')));
});
