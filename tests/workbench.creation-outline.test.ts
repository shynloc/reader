import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EditorState} from '@codemirror/state';
import {documentOutline} from '../src/lib/workbench/creation-outline';

test('outline parses ATX and setext headings without losing order or duplicate titles',()=>{
  const source='# 一级\n\n## 重复\n\n## 重复\n\nSetext heading\n===============\n\n小标题\n------\n\n#no-space is not a heading\n';
  const outline=documentOutline(source);
  assert.deepEqual(outline.map(({level,label,line})=>({level,label,line})),[
    {level:1,label:'一级',line:1},
    {level:2,label:'重复',line:3},
    {level:2,label:'重复',line:5},
    {level:1,label:'Setext heading',line:7},
    {level:2,label:'小标题',line:10},
  ]);
  assert.notEqual(outline[1].from,outline[2].from);
  assert.equal(source.slice(outline[1].from,outline[1].to),'## 重复');
  assert.equal(source.slice(outline[3].from,outline[3].to),'Setext heading\n===============');
  assert.equal(source.slice(outline[4].from,outline[4].to),'小标题\n------');
});

test('fenced and indented code does not produce outline headings',()=>{
  const source='```markdown\n# fenced impostor\nSetext impostor\n---\n```\n\n    # indented impostor\n\nReal heading\n------------\n\n## Real second\n';
  const outline=documentOutline(source);
  assert.deepEqual(outline.map(entry=>entry.label),['Real heading','Real second']);
  assert.deepEqual(outline.map(entry=>entry.level),[2,2]);
});

test('CRLF, lone CR and emoji positions match actual CodeMirror UTF-16 document offsets',()=>{
  const source='😀 introduction\r\n# 标题😀\r## 第二节\r\n多行标题\r\n下一行\r\n-----\r\n';
  const before=source,editor=EditorState.create({doc:source}),doc=editor.doc.toString(),outline=documentOutline(source);
  assert.equal(source,before);assert.equal(doc,'😀 introduction\n# 标题😀\n## 第二节\n多行标题\n下一行\n-----\n');
  assert.deepEqual(outline.map(({level,label,line})=>({level,label,line})),[
    {level:1,label:'标题😀',line:2},
    {level:2,label:'第二节',line:3},
    {level:2,label:'多行标题 下一行',line:4},
  ]);
  for(const [entry,expected] of outline.map((entry,index)=>[entry,['# 标题😀','## 第二节','多行标题\n下一行\n-----'][index]] as const)){
    assert.equal(editor.doc.sliceString(entry.from,entry.to),expected);
    assert.equal(entry.from,doc.indexOf(expected));assert.ok(entry.from<=entry.to&&entry.to<=editor.doc.length);
  }
});

test('labels derive readable inline text while retaining original Markdown offsets',()=>{
  const source='# A **bold** [linked](https://example.invalid) `code` ![图像](https://example.invalid/p.png) <em>词</em>\n\n> ### 引用内标题\n';
  const outline=documentOutline(source);
  assert.deepEqual(outline.map(entry=>entry.label),['A bold linked code 图像 词','引用内标题']);
  assert.equal(source.slice(outline[0].from,outline[0].to),source.split('\n')[0]);
  assert.equal(source.slice(outline[1].from,outline[1].to),'### 引用内标题');
  assert.deepEqual(outline.map(entry=>entry.line),[1,3]);
});

test('empty heading is labelled explicitly; documents without headings return an empty outline',()=>{
  assert.deepEqual(documentOutline('Plain text\n\n```\n# not a title\n```'),[]);
  assert.deepEqual(documentOutline('#\n'),[{level:1,label:'（无标题）',from:0,to:1,line:1}]);
});
