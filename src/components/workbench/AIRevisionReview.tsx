'use client';
import {useMemo,useState} from 'react';
import {applyAIRevision,buildAIRevision} from '@/lib/workbench/ai-revision';
import {Panel} from './UI';
import './ai-revision.css';
export type AICandidate={id:string;base:string;proposal:string};
export function AIRevisionReview({candidate,current,onApply,onInsert,onRebase,onClose}:{candidate:AICandidate;current:string;onApply:(body:string)=>void;onInsert:(fragment:string)=>void;onRebase:()=>void;onClose:()=>void}){
  const [selected,setSelected]=useState<string[]>([]),[fragment,setFragment]=useState(''),[limit,setLimit]=useState(30),[error,setError]=useState('');
  const review=useMemo(()=>{try{return {revision:buildAIRevision(candidate.base,candidate.proposal),error:''};}catch(cause){return {revision:null,error:(cause as Error).message};}},[candidate]);
  const revision=review.revision,stale=current!==candidate.base;
  function adopt(){try{if(revision)onApply(applyAIRevision(current,revision,selected));}catch(cause){setError((cause as Error).message);}}
  return <Panel title="待采用的 AI 结果" action={<button type="button" className="wb-button" onClick={onClose}>关闭</button>}>
    <section className="wb-ai-review" aria-label="AI 改稿审阅">
      <p className="wb-muted">逐块选择要采用的修改，其余原文会保留。每次采用可用正文工具栏撤销；资料包和其他平台稿件保持独立。</p>
      {stale&&<div role="alert" className="wb-alert"><p>正文在预览后已有变化，请重新对照后再采用。</p><button type="button" className="wb-button" onClick={onRebase}>重新对照当前正文</button></div>}
      {(review.error||error)&&<p role="alert" className="wb-alert">{review.error||error}</p>}
      {revision&&<><p role="status">{revision.changes.length?`共 ${revision.changes.length} 处变更，已选择 ${selected.length} 处。`:'当前正文与提案一致。'}{revision.coarse?'较长或重复内容已合并为较大的变更块，可在下方选择提案片段。':''}</p>
        {!!revision.changes.length&&<><div className="wb-actions"><button type="button" className="wb-button" disabled={stale} onClick={()=>setSelected(revision.changes.map(change=>change.id))}>全选变更</button><button type="button" className="wb-button" disabled={stale||!selected.length} onClick={()=>setSelected([])}>清空选择</button></div>
          <div className="wb-ai-changes">{revision.changes.slice(0,limit).map((change,index)=><article className="wb-ai-change" key={change.id}><label className="wb-check"><input type="checkbox" aria-label={`采用第 ${index+1} 处变更`} disabled={stale} checked={selected.includes(change.id)} onChange={event=>setSelected(old=>event.target.checked?[...old,change.id]:old.filter(id=>id!==change.id))}/><strong>第 {index+1} 处 · {change.before?change.after?'替换':'删除':'新增'}</strong></label><details open><summary>对照原文与提案</summary><div className="wb-ai-change-columns"><section><h4>原文</h4><pre className="wb-ai-before">{change.before||'（空）'}</pre></section><section><h4>提案</h4><pre className="wb-ai-after">{change.after||'（删除此处）'}</pre></section></div></details></article>)}</div>
          {revision.changes.length>limit&&<button type="button" className="wb-button" onClick={()=>setLimit(value=>value+30)}>继续显示变更（还有 {revision.changes.length-limit} 处）</button>}
          <button type="button" className="primary" disabled={stale||!selected.length} onClick={adopt}>采用所选变更（{selected.length}）</button></>}
      </>}
      <details><summary>查看完整提案，或选取片段插入</summary><label className="wb-field"><span>完整 AI 提案（可选择片段）</span><textarea aria-label="AI 提案片段选择" readOnly rows={9} value={candidate.proposal} onSelect={event=>setFragment(event.currentTarget.value.slice(event.currentTarget.selectionStart,event.currentTarget.selectionEnd))}/></label><p className="wb-muted">选中这段提案中需要的文字，插入正文最后的编辑位置或替换正文原有选区。</p><button type="button" className="wb-button" disabled={stale||!fragment} onClick={()=>onInsert(fragment)}>插入所选提案片段（{Array.from(fragment).length} 字符）</button></details>
      <div className="wb-actions"><button type="button" className="wb-button" disabled={stale} onClick={()=>onInsert(candidate.proposal)}>插入完整回复／替换正文选区</button><button type="button" className="wb-button" disabled={stale} onClick={()=>onApply(candidate.proposal)}>采用完整提案为正文</button><button type="button" className="wb-button" disabled={stale} onClick={()=>onApply(current.trimEnd()+'\n\n'+candidate.proposal)}>追加完整回复到正文</button></div>
    </section>
  </Panel>;
}
