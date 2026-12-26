'use client';
import {useEffect,useRef,useState} from 'react';
import {api} from './api';
import {Modal} from './UI';
import type {PortableExportPreview,PortableExportRequest} from '@/lib/workbench/portable-editor-shared';

export function PortableEditorExport({prepare,signature,disabled,notify}:{prepare:()=>Promise<PortableExportRequest|null>;signature:string;disabled?:boolean;notify:(message:string)=>void}){
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[preview,setPreview]=useState<PortableExportPreview|null>(null),[request,setRequest]=useState<PortableExportRequest|null>(null),[savedSignature,setSavedSignature]=useState('');
  const generation=useRef(0);useEffect(()=>()=>{generation.current++;},[]);
  async function inspect(){
    const run=++generation.current;setOpen(true);setBusy(true);setError('');setPreview(null);setRequest(null);
    try{const selected=await prepare();if(!selected)throw new Error('请先选择并保存当前稿件。');const result=await api('editor-export?preview=1',{method:'POST',body:JSON.stringify(selected)}) as PortableExportPreview;if(run!==generation.current)return;setPreview(result);setRequest(selected);setSavedSignature(signature);}
    catch(cause){if(run===generation.current)setError(cause instanceof Error?cause.message:'便携包预览失败。');}
    finally{if(run===generation.current)setBusy(false);}
  }
  async function download(){
    if(!preview?.canExport||!request||signature!==savedSignature)return;setBusy(true);setError('');const run=generation.current;
    try{
      const response=await fetch('/api/workbench/editor-export',{method:'POST',headers:{'Content-Type':'application/json'},cache:'no-store',body:JSON.stringify({...request,fingerprint:preview.fingerprint})});
      if(!response.ok){const body=await response.json().catch(()=>({}));throw new Error(body.error||'便携包导出失败。');}
      if(!response.headers.get('Content-Type')?.includes('application/zip'))throw new Error('服务器未返回有效ZIP，请重新预览。');
      const blob=await response.blob();if(run!==generation.current)return;
      const filename=response.headers.get('Content-Disposition')?.split("filename*=UTF-8''")[1],url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=filename?decodeURIComponent(filename):preview.title+'.reader.zip';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);notify('当前稿件、平台字段与已校验图片素材已导出为可回读便携包。');setOpen(false);
    }catch(cause){if(run===generation.current)setError(cause instanceof Error?cause.message:'便携包导出失败。');}
    finally{if(run===generation.current)setBusy(false);}
  }
  const changed=!!preview&&signature!==savedSignature;
  return <><button type="button" disabled={disabled||busy} onClick={inspect}>导出便携 ZIP（含图片素材）</button>{open&&<Modal title="当前稿件便携包" onClose={()=>{generation.current++;setOpen(false);setBusy(false);}}>
    <p>先保存当前稿件和资料，再检查图片素材。此包可从已有“迁入编辑器文稿”入口回读；不会包含账号连接、身份会话、发布授权或完整历史库。</p>
    {busy&&!preview&&<p role="status">正在保存并检查图片素材…</p>}{error&&<p className="wb-alert danger" role="alert">{error}</p>}
    {preview&&<><h3>{preview.title}</h3><p className="wb-muted">平台：{preview.platform} · 稿件修订 {preview.revision} · 来源项目修订 {preview.sourceProjectRevision}<br/>图片素材 {preview.images.length} 份 · 总内容 {(preview.totalBytes/1024/1024).toFixed(2)} MiB（上限35MiB）</p>
      {preview.images.length?<div className="wb-table-wrap"><table><thead><tr><th>图片素材</th><th>大小</th><th>SHA-256</th></tr></thead><tbody>{preview.images.map(image=><tr key={image.sha256}><td>{image.name}<small>{image.mime}</small></td><td>{(image.bytes/1024).toFixed(1)} KiB</td><td><code style={{wordBreak:'break-all'}}>{image.sha256}</code></td></tr>)}</tbody></table></div>:<p className="wb-muted">当前可打包图片素材为0份。</p>}
      {preview.issues.length>0&&<div role="alert" className="wb-alert danger"><strong>尚不能生成完整便携包</strong><ul>{preview.issues.map((issue,index)=><li key={index}>{issue.message}</li>)}</ul></div>}
      {preview.warnings.map((warning,index)=><p className="wb-muted" key={index}>{warning}</p>)}{changed&&<p className="wb-notice">稿件或资料已变化，请重新保存并预览。</p>}
    </>}
    <div className="wb-actions"><button type="button" disabled={busy} onClick={inspect}>重新保存并预览</button><button type="button" className="primary" disabled={busy||!preview?.canExport||!request||changed} onClick={download}>{busy?'正在处理…':'下载已核验的便携包'}</button></div>
  </Modal>}</>;
}
