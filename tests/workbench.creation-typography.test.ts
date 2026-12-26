import test from 'node:test';
import assert from 'node:assert/strict';
import {captureEditorTypography,editorTypographyPatch,editorVersionSignature,historyTypographyFields,restoredEditorTypography} from '../src/lib/workbench/creation-typography';
import {formatPlatform} from '../src/lib/platform-format';
import {withBoundedDraftHistory} from '../src/lib/workbench/source-baseline';

test('editor typography leaves legacy fields absent and clears existing merged settings explicitly',()=>{
  assert.deepEqual(editorTypographyPatch({},undefined),{});
  assert.deepEqual(editorTypographyPatch({},{}),{});
  assert.deepEqual(editorTypographyPatch({typography:{size:18}},undefined),{typography:null});
  assert.deepEqual(editorTypographyPatch({typography:null},null),{typography:null});
  assert.deepEqual(editorTypographyPatch({},{size:18,fontPreset:'serif'}),{typography:{fontPreset:'serif',size:18}});
  assert.throws(()=>editorTypographyPatch({},{size:100}),/字号/);
  assert.throws(()=>editorTypographyPatch({},{css:'color:red'}),/自定义样式/);
});

test('same-body typography revisions remain distinct and restore known defaults without inventing old styles',()=>{
  const legacy={title:'真实源稿',body:'# 原文\n\n不改正文'},defaults={...legacy,...captureEditorTypography({})},custom={...legacy,...captureEditorTypography({typography:{size:18,lineHeight:2,paragraphGap:24}})};
  assert.notEqual(editorVersionSignature(defaults),editorVersionSignature(custom));
  assert.notEqual(editorVersionSignature(legacy),editorVersionSignature(defaults));
  const history=[defaults,custom].map((value,index)=>({...value,id:String(index),at:'2026-10-28T00:00:00.000Z',reason:'调整排版前版本'}));
  const bounded=withBoundedDraftHistory({...legacy,typography:{size:20}},history);
  assert.deepEqual((bounded.history[0] as any).typography,null);
  assert.deepEqual((bounded.history[1] as any).typography,{size:18,lineHeight:2,paragraphGap:24});
  assert.equal(restoredEditorTypography(defaults,{size:20}),undefined);
  assert.deepEqual(restoredEditorTypography(custom,{size:20}),custom.typography);
  assert.deepEqual(restoredEditorTypography(historyTypographyFields(legacy),{size:20}),{size:20});
  assert.deepEqual(historyTypographyFields({typography:{background:'red'}}),{});
  assert.deepEqual(historyTypographyFields({}),{});
  assert.deepEqual(historyTypographyFields({typography:null}),{typography:null});
});

test('saved/copied/JSON typography controls reach the formatter while Markdown stays unchanged',async()=>{
  const body='# 标题\n\n正文 **加粗**\n\n第二段。',old=await formatPlatform({title:'标题',body,platform:'wechat',theme:'editorial'});
  const patch=editorTypographyPatch({},{fontPreset:'serif',size:18,lineHeight:2.1,paragraphGap:26,letterSpacing:0.8});
  const copy=editorTypographyPatch({},patch.typography),roundTrip=JSON.parse(JSON.stringify({title:'标题',body,...copy}));
  assert.equal(roundTrip.body,body);assert.deepEqual(roundTrip.typography,patch.typography);
  const formatted=await formatPlatform({...roundTrip,platform:'wechat',theme:'editorial'});
  assert.equal(formatted.issues.some(issue=>issue.severity==='error'),false);
  assert.match(formatted.html,/font-size:18px/);assert.match(formatted.html,/line-height:2\.1/);assert.match(formatted.html,/letter-spacing:0\.8px/);assert.match(formatted.html,/SimSun/);
  assert.notEqual(formatted.html,old.html);
  const reset=await formatPlatform({title:'标题',body,platform:'wechat',theme:'editorial',typography:editorTypographyPatch(roundTrip,undefined).typography});
  assert.equal(reset.html,old.html);
});
