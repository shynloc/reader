'use client';
import {useEffect,useRef,useState} from 'react';
import type {SourceSnapshotArtifactSummary} from '@/lib/workbench/source-snapshot-control';
import {api} from './api';
import {Panel} from './UI';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function summary(value:unknown):SourceSnapshotArtifactSummary{
  const item=value as SourceSnapshotArtifactSummary;
  const counts=[item?.database?.tables,item?.database?.rows,item?.media?.files,item?.media?.bytes,item?.media?.referenced,item?.media?.unreferenced,item?.archive?.bytes,item?.archive?.frames];
  if(!item||!uuid.test(item.id)||!Number.isFinite(Date.parse(item.createdAt))||item.mode!=='rehearsal'||item.cutoverFrozen!==false||counts.some(count=>!Number.isSafeInteger(count)||count<0)||![item.database.schemaHash,item.database.dataHash,item.archive.cipherHash,item.archive.plainHash].every(hash=>typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash)))throw new Error('快照摘要不完整，请刷新核对。');
  return item;
}
const bytes=(value:number)=>value<1024?value+' B':value<1024*1024?(value/1024).toFixed(1)+' KB':(value/1024/1024).toFixed(1)+' MB';

export function SourceSnapshotExport({notify}:{notify:(message:string)=>void}){
  const [items,setItems]=useState<SourceSnapshotArtifactSummary[]>([]),[selected,setSelected]=useState(''),[busy,setBusy]=useState(false),[loading,setLoading]=useState(true),[message,setMessage]=useState('');
  const mounted=useRef(false),creation=useRef<AbortController|null>(null),listing=useRef<AbortController|null>(null),notifyRef=useRef(notify);notifyRef.current=notify;
  async function reload(){
    listing.current?.abort();const controller=new AbortController();listing.current=controller;if(mounted.current)setLoading(true);
    try{const response=await api('source-snapshots',{signal:controller.signal});if(!Array.isArray(response.items))throw new Error('快照列表未完整返回。');const next=response.items.map(summary).sort((a:SourceSnapshotArtifactSummary,b:SourceSnapshotArtifactSummary)=>b.createdAt.localeCompare(a.createdAt));
      if(mounted.current&&!controller.signal.aborted){setItems(next);setSelected(current=>next.some((item:SourceSnapshotArtifactSummary)=>item.id===current)?current:next[0]?.id||'');}
    }catch(error){if(mounted.current&&!controller.signal.aborted)setMessage((error as Error).message);}
    finally{if(mounted.current&&listing.current===controller)setLoading(false);}
  }
  useEffect(()=>{mounted.current=true;void reload();return()=>{mounted.current=false;listing.current?.abort();creation.current?.abort();};},[]);
  async function create(){
    if(creation.current)return;listing.current?.abort();listing.current=null;setLoading(false);const controller=new AbortController();creation.current=controller;setBusy(true);setMessage('正在读取一致时间点的数据，并核验原图与加密文件…');
    try{const response=await api('source-snapshots',{method:'POST',body:'{}',signal:controller.signal}),item=summary(response.item);
      if(mounted.current&&!controller.signal.aborted){setItems(current=>[item,...current.filter(previous=>previous.id!==item.id)]);setSelected(item.id);setMessage('加密快照已生成，可以下载保存。');notifyRef.current('完整迁移快照已生成');}
    }catch(error){if(mounted.current){const reason=controller.signal.aborted?'已取消等待，可刷新列表核对已完成的快照。':(error as Error).message;setMessage(reason);if(!controller.signal.aborted)notifyRef.current(reason);}}
    finally{if(creation.current===controller)creation.current=null;if(mounted.current)setBusy(false);}
  }
  const current=items.find(item=>item.id===selected);
  return <Panel title="完整迁移快照" action={<div className="wb-actions"><button className="wb-button" disabled={busy||loading} onClick={()=>{setMessage('');void reload();}}>刷新快照</button><button className="primary" disabled={busy} onClick={()=>void create()}>{busy?'生成中…':'生成加密快照'}</button>{busy&&<button className="wb-button" onClick={()=>creation.current?.abort()}>取消等待</button>}</div>}>
    <p className="wb-muted">包含账号身份、全部修订、操作记录、连接密文和原图。下载后请妥善保存，恢复时还需要原部署主密钥。</p>
    <p className="wb-muted">本次生成一致时间点的迁移预演快照，正式切换另行执行。</p>
    {message&&<p role="status" aria-live="polite">{message}</p>}
    {loading&&!current&&<p className="wb-muted">正在读取已有快照…</p>}
    {!loading&&!items.length&&!busy&&!message&&<p className="wb-muted">暂无可下载的完整快照。</p>}
    {items.length>1&&<label className="wb-field">已完成的快照<select aria-label="已完成的迁移快照" value={selected} onChange={event=>setSelected(event.target.value)}>{items.map(item=><option key={item.id} value={item.id}>{new Date(item.createdAt).toLocaleString()} · {bytes(item.archive.bytes)}</option>)}</select></label>}
    {current&&<div className="wb-stack">
      <div className="wb-metric-values"><span>数据库 {current.database.tables.toLocaleString()} 表 · {current.database.rows.toLocaleString()} 行</span><span>原图 {current.media.files.toLocaleString()} 份 · {bytes(current.media.bytes)}</span><span>加密文件 {bytes(current.archive.bytes)}</span></div>
      <p className="wb-muted">生成于 {new Date(current.createdAt).toLocaleString()}{current.media.unreferenced>0?' · 含 '+current.media.unreferenced.toLocaleString()+' 份未关联文件，已一并保留。':''}</p>
      <div className="wb-actions"><a className="wb-button primary" href={'/api/workbench/source-snapshots?id='+encodeURIComponent(current.id)} download={'reader-private-snapshot-'+current.id+'.rwbs'}>下载加密快照</a></div>
      <details><summary>完整性摘要</summary><p className="wb-muted">文件 SHA-256</p><code style={{overflowWrap:'anywhere'}}>{current.archive.cipherHash}</code><p className="wb-muted">数据 SHA-256</p><code style={{overflowWrap:'anywhere'}}>{current.database.dataHash}</code></details>
    </div>}
  </Panel>;
}
