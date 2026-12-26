'use client';
import React,{useEffect,useMemo,useState} from 'react';
import {convert} from '@/lib/vendor/x-editor/convert';
import {sha256,type RenderNode} from '@/lib/vendor/x-editor/types';
import {parseXRender,type XRender} from '@/lib/workbench/x-render-shared';

export function XRenderPanel({body,value,disabled,busy,onGenerate,readOnly=false}:{body:string;value:unknown;disabled:boolean;busy:boolean;onGenerate:()=>void;readOnly?:boolean}){
  const conversion=useMemo(()=>convert(body),[body]),nodes=conversion.nodes.filter((node):node is RenderNode=>node.kind==='render');
  const [checked,setChecked]=useState<{body:string;hash:string;error:string}>({body:'',hash:'',error:''});
  useEffect(()=>{let live=true;void sha256(body).then(hash=>{if(live)setChecked({body,hash,error:''});}).catch(()=>{if(live)setChecked({body,hash:'',error:'浏览器无法校验正文，请使用支持 Web Crypto 的环境。'});});return()=>{live=false;};},[body]);
  if(!nodes.length)return null;
  let rendered:XRender|undefined,error=checked.body===body?checked.error:'';
  if(checked.body===body&&checked.hash)try{rendered=parseXRender(value,checked.hash,conversion);}catch(cause){error=cause instanceof Error?cause.message:'图片映射无效。';}
  return <section className="wb-x-render" aria-label="X 长文代码和表格图片">
    <strong>X 长文代码与表格图片</strong><p className="wb-muted">当前正文含 {nodes.length} 处代码或表格。生成 PNG 不改写 Markdown；图片按正文顺序在此单独预览，正文预览仍显示 Markdown。发布前会再次核对正文和私有素材，平台最终效果仍需实际核验。</p>
    {checked.body!==body?<p role="status">正在核对正文…</p>:error?<p className="wb-alert">{error}</p>:rendered?<p role="status">图片已关联到当前正文；还未上传至 X，发布前仍会验证文件。</p>:null}
    {!readOnly&&<button type="button" className="wb-button" disabled={disabled||busy||checked.body!==body||!!checked.error} onClick={onGenerate}>{busy?'正在生成并保存图片…':rendered?'重新生成图片':'生成代码与表格图片'}</button>}
    {!readOnly&&disabled&&!busy&&<p className="wb-muted">请先保存当前平台稿并等待其他操作完成。</p>}
    {readOnly&&!rendered&&checked.body===body&&!error&&<p className="wb-muted">尚未关联派生图片，请在编辑器中生成并核对。</p>}
    {rendered&&nodes.map((node,index)=><article key={node.id} className="wb-x-render-node"><p>{node.renderKind==='code'?'代码块':'表格'} · 第 {node.line} 行 · {rendered!.parts[index].assets.length} 张</p>{rendered!.parts[index].assets.map((asset,page)=><figure key={asset.id}><img loading="lazy" src={'/api/workbench/assets/'+asset.id} alt={`${node.renderKind==='code'?'代码':'表格'}，第 ${page+1} 张`}/><figcaption><a href={'/api/workbench/assets/'+asset.id} download={`x-${node.renderKind}-${index+1}-${page+1}.png`}>下载 PNG</a></figcaption></figure>)}</article>)}
  </section>;
}
