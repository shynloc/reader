import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EditorState} from '@codemirror/state';
import {history,undo,redo} from '@codemirror/commands';
import {buildAIRevision,applyAIRevision} from '../src/lib/workbench/ai-revision';
import {isolatedAIReplacement} from '../src/lib/workbench/editor-replacement';

test('separate AI changes can be accepted independently, including deletions and insertions',()=>{
  const before='# 标题\n\n原始开头\n\n保持甲\n\n应删除的说明\n\n保持乙\n\n结尾\n';
  const after='# 标题\n\n新的开头\n\n保持甲\n\n保持乙\n\n结尾\n\n新增来源\n';
  const review=buildAIRevision(before,after);assert.equal(review.changes.length,3);
  assert.equal(applyAIRevision(before,review,[review.changes[0].id]),before.replace('原始开头','新的开头'));
  assert.equal(applyAIRevision(before,review,[review.changes[1].id]),before.replace('应删除的说明\n\n',''));
  assert.equal(applyAIRevision(before,review,[review.changes[2].id]),before+'\n新增来源\n');
  const first=applyAIRevision(before,review,[review.changes[0].id]),remaining=buildAIRevision(first,after);assert.equal(remaining.changes.length,2);assert.equal(applyAIRevision(first,remaining,remaining.changes.map(c=>c.id)),after);
});
test('review refuses stale text and unknown selections rather than overwriting newer writing',()=>{
  const review=buildAIRevision('旧稿\n','提案\n');assert.throws(()=>applyAIRevision('手工修改\n',review,[review.changes[0].id]),/重新对照/);assert.throws(()=>applyAIRevision(review.base,review,['old-change']),/失效/);assert.equal(applyAIRevision(review.base,review,[]),review.base);
});
test('exact line endings, Unicode, repeats, empty bodies and trailing newlines survive every selected change',()=>{
  for(const [a,b]of [['','新稿'],['删除全部',''],['相同\n','相同\n'],['a\r\n\r\n🧑‍💻\r\n重复\r\n重复\r\n尾','a\r\n\r\n🔥\r\n重复\r\n尾\r\n'],['a\nb\n','a\nb'],['x\nx\ny\nx\n','x\ny\nx\nx\n']]){
    const review=buildAIRevision(a,b);assert.equal(applyAIRevision(a,review,review.changes.map(c=>c.id)),b);assert.equal(applyAIRevision(a,review,[]),a);
    for(const change of review.changes)assert.equal(a.slice(change.from,change.to),change.before);
  }
});
test('bounded long-document matching keeps distant unchanged anchors and exposes coarse fallback',()=>{
  const original=Array.from({length:1600},(_,i)=>'段落 '+i+'\n').join(''),proposal=original.replace('段落 21\n','修改 21\n').replace('段落 1500\n','修改 1500\n');
  const review=buildAIRevision(original,proposal);assert.equal(review.changes.length,2);assert.equal(applyAIRevision(original,review,review.changes.map(c=>c.id)),proposal);
  const coarse=buildAIRevision('a\n'.repeat(700),'b\n'.repeat(700));assert.equal(coarse.coarse,true);assert.equal(applyAIRevision(coarse.base,coarse,coarse.changes.map(c=>c.id)),coarse.proposal);
  const manyLines=buildAIRevision('\n'.repeat(20_002),'next');assert.equal(manyLines.coarse,true);assert.equal(applyAIRevision(manyLines.base,manyLines,['ai-change-1']),'next');assert.throws(()=>buildAIRevision('a'.repeat(1_000_001),''),/过长/);
});
test('deterministic varied edits reconstruct exactly without changing unselected source spans',()=>{
  let seed=43;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32;};
  for(let trial=0;trial<100;trial++){
    const source=Array.from({length:35},(_,i)=>random()<.3?'重复\n':'line '+i+'\n'),target=[...source];
    for(let i=0;i<8;i++){const at=Math.floor(random()*(target.length+1));target.splice(at,random()<.5?1:0,'编辑 '+trial+':'+i+'\n');}
    const a=source.join(''),b=target.join(''),review=buildAIRevision(a,b);assert.equal(applyAIRevision(a,review,review.changes.map(c=>c.id)),b);
    const selected=review.changes.filter((_,i)=>i%2===0);let expected=a;for(const c of [...selected].reverse())expected=expected.slice(0,c.from)+c.after+expected.slice(c.to);assert.equal(applyAIRevision(a,review,selected.map(c=>c.id)),expected);
  }
});
test('an accepted proposal is one isolated CodeMirror undo step and stale editor state is rejected',()=>{
  let state=EditorState.create({doc:'正文',extensions:[history()]});state=state.update({changes:{from:2,insert:'（手写）'},userEvent:'input.type'}).state;
  const manual=state.doc.toString();assert.equal(isolatedAIReplacement(state,'旧版本','不可写'),null);
  state=state.update(isolatedAIReplacement(state,manual,'正文（部分 AI 修改）')!).state;
  const editor={get state(){return state;},dispatch(transaction:any){state=transaction.state;}};
  assert.equal(undo(editor),true);assert.equal(state.doc.toString(),manual);assert.equal(redo(editor),true);assert.equal(state.doc.toString(),'正文（部分 AI 修改）');assert.equal(undo(editor),true);assert.equal(undo(editor),true);assert.equal(state.doc.toString(),'正文');
});
