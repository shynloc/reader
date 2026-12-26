'use client';
import {useState} from 'react';
import twitter from 'twitter-text';
import './x-post-conversion.css';
import {convertXPost} from '@/lib/workbench/x-post-conversion';
import {Modal} from './UI';

export function XPostConversion({body,platform,disabled,onApply}:{body:string;platform:'x_post'|'x_thread';disabled:boolean;onApply:(expected:string,next:string)=>boolean}){
  const [proposal,setProposal]=useState<{base:string;platform:'x_post'|'x_thread';body:string;notes:string[]}|null>(null);
  const stale=!!proposal&&(proposal.base!==body||proposal.platform!==platform);
  const posts=proposal?(proposal.platform==='x_thread'?proposal.body.split(/^\s*---\s*$/m).map(part=>part.trim()).filter(Boolean):[proposal.body]):[];
  return <>
    <button type="button" disabled={disabled||!body.trim()} onClick={()=>setProposal({base:body,platform,...convertXPost(body,platform)})}>预览转为 X 纯文本</button>
    {proposal&&<Modal title="检查 X 纯文本转换" onClose={()=>setProposal(null)}>
      <p>这是可撤销的转换建议。请检查内容、链接和分帖；采用后只修改当前平台稿，源稿和已创建的发布任务保持原样。</p>
      {proposal.notes.map(note=><p className="wb-notice" key={note}>{note}</p>)}
      {stale&&<p role="alert" className="wb-alert">正文或平台在预览后发生变化，请关闭并重新预览。</p>}
      <label className="wb-field"><span>转换结果（查看后可在编辑器继续修改）</span><textarea aria-label="X 纯文本转换预览" rows={12} readOnly value={proposal.body}/></label>
      <section className="wb-x-conversion-posts" aria-label="转换后的分帖预览"><div className="wb-x-conversion-heading"><strong>{proposal.platform==='x_thread'?'建议分帖':'帖文预览'}</strong><span>{posts.length} {proposal.platform==='x_thread'?'条':'篇'}</span></div>{posts.map((post,index)=>{const weighted=twitter.parseTweet(post).weightedLength;return <article className="wb-x-conversion-post" key={index}><header><span>{String(index+1).padStart(2,'0')} / {String(posts.length).padStart(2,'0')}</span><span className={weighted>280?'is-over-limit':''}>{weighted} / 280</span></header><p>{post}</p>{weighted>280&&<small role="status">超过标准帖文加权长度，请继续编辑。</small>}</article>;})}</section>
      <div className="wb-actions"><button type="button" disabled={stale||disabled} onClick={()=>{if(onApply(proposal.base,proposal.body))setProposal(null);}}>采用转换结果</button><button type="button" onClick={()=>setProposal(null)}>取消</button></div>
    </Modal>}
  </>;
}
