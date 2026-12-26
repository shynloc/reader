'use client';
import {useEffect,useId,useRef,useState} from 'react';
import {api} from './api';

type SourceIdentity={sourceId:string;bootId:string;instanceId:string};
export type LocalSourceHandoffStatus={local:boolean;canFreeze:boolean;phase:string;source?:SourceIdentity};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const phases=new Set(['not-local','tracking-disabled','unadopted','adopting','open','preparing','draining','frozen','snapshotting','closing','closed','failed','blocked','persisted-fence','unavailable']);
const failureMessage='无法完成迁移交接，请刷新页面核对状态。';

/** Select only the public status contract; server errors and extra fields never enter UI state. */
export function parseLocalSourceHandoffStatus(value:unknown):LocalSourceHandoffStatus{
  const item=value as LocalSourceHandoffStatus;
  if(!item||typeof item.local!=='boolean'||typeof item.canFreeze!=='boolean'||typeof item.phase!=='string'||!phases.has(item.phase))throw new Error('交接状态不可用。');
  let source:SourceIdentity|undefined;
  if(item.source!==undefined){
    if(!item.source||typeof item.source.sourceId!=='string'||!/^[a-f0-9]{64}$/.test(item.source.sourceId)||typeof item.source.bootId!=='string'||!uuid.test(item.source.bootId)||typeof item.source.instanceId!=='string'||!uuid.test(item.source.instanceId))throw new Error('交接状态不可用。');
    source={sourceId:item.source.sourceId,bootId:item.source.bootId,instanceId:item.source.instanceId};
  }
  if(item.canFreeze&&(!item.local||item.phase!=='open'||!source))throw new Error('交接状态不可用。');
  return {local:item.local,canFreeze:item.canFreeze,phase:item.phase,...(source?{source}:{})};
}

function phaseMessage(status:LocalSourceHandoffStatus){
  if(status.phase==='tracking-disabled')return '维护流程尚未进入切换阶段，仍可正常编辑';
  if(status.phase==='closed')return '本机已封存并停止写入，源数据保留。';
  if(status.canFreeze)return '准备就绪，可以生成最终交接包。';
  if(['preparing','draining','frozen','snapshotting','closing'].includes(status.phase))return '迁移交接正在进行，请查看浏览器下载。';
  return '当前无法启动迁移交接，请按维护流程核对。';
}

export function LocalSourceHandoff(){
  const [status,setStatus]=useState<LocalSourceHandoffStatus|null>(null),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[message,setMessage]=useState('');
  const mounted=useRef(false),listing=useRef<AbortController|null>(null),submitted=useRef(false),target='reader-local-handoff-'+useId().replace(/[^a-zA-Z0-9_-]/g,'');
  async function reload(){
    if(submitted.current)return;
    listing.current?.abort();const controller=new AbortController();listing.current=controller;setLoading(true);setMessage('');
    try{const next=parseLocalSourceHandoffStatus(await api('freeze',{signal:controller.signal}));if(mounted.current&&!controller.signal.aborted)setStatus(next);}
    catch{if(mounted.current&&!controller.signal.aborted){setMessage('暂时无法读取交接状态，请稍后重试。');setStatus(current=>current?{...current,canFreeze:false}:null);}}
    finally{if(mounted.current&&listing.current===controller)setLoading(false);}
  }
  useEffect(()=>{mounted.current=true;void reload();return()=>{mounted.current=false;listing.current?.abort();};},[]);
  if(!status?.local)return null;
  return <details className="wb-panel glass">
    <summary style={{cursor:'pointer',fontWeight:500}}>迁移交接</summary>
    <div className="wb-stack" style={{marginTop:16}}>
      <p className="wb-muted">生成最终交接包并封存本机。封存后，本机停止写入，源数据保留。请妥善保存浏览器下载的交接包。</p>
      <p role="status" aria-live="polite">{busy?'交接请求已提交，请查看浏览器下载。提交请求不代表封存已完成。':message||phaseMessage(status)}</p>
      <form method="post" action="/api/workbench/freeze" target={target} onSubmit={event=>{
        if(submitted.current||loading||!status.canFreeze||!status.source){event.preventDefault();return;}
        submitted.current=true;setMessage('');setBusy(true);
      }}>
        <input type="hidden" name="action" value="freeze"/>
        {status.source&&<><input type="hidden" name="sourceId" value={status.source.sourceId}/><input type="hidden" name="bootId" value={status.source.bootId}/><input type="hidden" name="instanceId" value={status.source.instanceId}/></>}
        <div className="wb-actions"><button type="submit" className="wb-button danger" disabled={busy||loading||!status.canFreeze}>{busy?'请求已提交':'下载最终交接包并封存本机'}</button><button type="button" className="wb-button" disabled={busy||loading} onClick={()=>void reload()}>{loading?'读取状态中…':'刷新交接状态'}</button></div>
      </form>
      <iframe name={target} title="迁移交接下载" hidden aria-hidden="true" onLoad={event=>{
        if(!submitted.current)return;
        // Attachments do not provide a completion event. Only an actual same-origin JSON
        // failure is handled here; iframe load and later 503s never imply successful sealing.
        try{const body=event.currentTarget.contentDocument?.body?.textContent?.trim();if(!body||body.length>8192)return;const value=JSON.parse(body) as {error?:unknown};if(!value||typeof value!=='object'||!('error' in value))return;}
        catch{return;}
        submitted.current=false;setBusy(false);setMessage(failureMessage);setStatus(current=>current?{...current,canFreeze:false}:null);
      }}/>
    </div>
  </details>;
}
