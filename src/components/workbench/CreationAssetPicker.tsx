'use client';
import {useMemo,useState} from 'react';
import type {WBRecord} from './api';
import type {ScanCoverage} from '@/lib/workbench/record-scan';
import './creation-asset-picker.css';

const imageTypes=new Set(['image/png','image/jpeg','image/webp','image/gif']);
const pageSize=12;
const assetUrl=(id:string)=>'/api/workbench/assets/'+encodeURIComponent(id);
const nameOf=(item:WBRecord)=>typeof item.data.name==='string'&&item.data.name.trim()?item.data.name:typeof item.data.filename==='string'&&item.data.filename.trim()?item.data.filename:'未命名图片';

/** Selects from the loaded private asset records; choosing never uploads or writes. */
export function CreationAssetPicker({items,selectedUrl,onSelect,coverage,loadMore,refresh,disabled=false}:{
 items:WBRecord[];selectedUrl:string;onSelect:(value:{url:string;name:string})=>void;coverage?:ScanCoverage;
 loadMore?:(kind:string)=>Promise<void>;refresh:()=>Promise<void>;disabled?:boolean;
}){
 const [query,setQuery]=useState(''),[page,setPage]=useState(0),[working,setWorking]=useState(false),[error,setError]=useState(''),[failed,setFailed]=useState<Record<string,boolean>>({});
 const matching=useMemo(()=>{const q=query.trim().toLocaleLowerCase();return items.filter(item=>item.kind==='assets'&&item.data.status!=='archived'&&imageTypes.has(String(item.data.mime))&&nameOf(item).toLocaleLowerCase().includes(q));},[items,query]);
 const pageCount=Math.max(1,Math.ceil(matching.length/pageSize)),currentPage=Math.min(page,pageCount-1),visible=matching.slice(currentPage*pageSize,(currentPage+1)*pageSize);
 async function action(run:()=>Promise<void>){if(working)return;setWorking(true);setError('');try{await run();}catch(e){setError(e instanceof Error?e.message:'素材列表读取失败，请重试。');}finally{setWorking(false);}}
 return <section className="wb-asset-picker" aria-label="从素材库选择图片">
  <div className="wb-asset-picker-heading"><div><strong>从素材库选择图片</strong><p className="wb-muted">选择后可核对地址与图片说明，再插入正文、设置封面或添加附件。</p></div><span className="wb-asset-picker-count">{matching.length} <small>张已载入</small></span></div>
  <label className="wb-field"><span>搜索已载入图片</span><input type="search" value={query} onInput={e=>{setQuery(e.currentTarget.value);setPage(0);}} placeholder="按素材名称搜索"/></label>
  {coverage?.changed?<p role="status" className="wb-asset-picker-notice">素材列表在加载时发生变化，当前结果可能不完整。<button type="button" className="wb-text-button" disabled={disabled||working} onClick={()=>void action(refresh)}>刷新素材列表</button></p>:coverage?.hasMore?<p role="status" className="wb-asset-picker-notice">当前仅搜索已载入的素材，还有更多素材未载入。</p>:null}
  {error&&<p role="alert" className="wb-alert">{error}</p>}
  {visible.length?<div className="wb-asset-picker-grid">{visible.map(item=>{const url=assetUrl(item.id),name=nameOf(item),key=item.id+':'+item.revision,bad=!!failed[key],selected=selectedUrl===url;return <button key={key} type="button" className={'wb-asset-picker-card'+(selected?' is-selected':'')} aria-label={'选择图片 '+name} aria-pressed={selected} disabled={disabled} onClick={()=>onSelect({url,name})}>
    <span className="wb-asset-picker-image">{bad?<span className="wb-asset-picker-image-error">图片无法预览</span>:<img src={url} alt="" loading="lazy" onError={()=>setFailed(old=>({...old,[key]:true}))}/>}</span><span className="wb-asset-picker-name">{name}</span><span className="wb-asset-picker-meta">{String(item.data.mime).replace('image/','').toUpperCase()}{Number.isFinite(Number(item.data.width))&&Number(item.data.width)>0&&Number.isFinite(Number(item.data.height))&&Number(item.data.height)>0?' · '+item.data.width+' × '+item.data.height:''}{bad?' · 选用后请核对原图':''}</span><span className="wb-asset-picker-choice">{selected?'已选择':'选择'}</span>
  </button>;})}</div>:<p className="wb-muted wb-asset-picker-empty">{query?'已载入图片中没有匹配结果。':'已载入范围内没有可用图片。'}{coverage?.hasMore&&!coverage.changed?' 可继续载入更多。':''}</p>}
  <div className="wb-actions wb-asset-picker-pages"><button type="button" className="wb-button" disabled={disabled||working||currentPage===0} onClick={()=>setPage(currentPage-1)}>上一页</button><span className="wb-muted">{currentPage+1} / {pageCount}</span><button type="button" className="wb-button" disabled={disabled||working||currentPage+1>=pageCount} onClick={()=>setPage(currentPage+1)}>下一页</button>{coverage?.hasMore&&!coverage.changed&&<button type="button" className="wb-button" disabled={disabled||working||!loadMore} onClick={()=>void action(()=>loadMore!('assets'))}>{working?'正在载入…':'继续载入素材'}</button>}</div>
 </section>;
}
