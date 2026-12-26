'use client';
import {useRef,useState} from 'react';
import {ArrowSquareOut,MagnifyingGlass,Plus} from '@phosphor-icons/react';
import {api,type PageProps} from './api';
import {Empty,Field,Panel,Tag} from './UI';
import type {WebSearchResponse,WebSearchResult} from '@/lib/workbench/search';

const identity=(value:string)=>{try{const url=new URL(value);url.hash='';return url.href;}catch{return value;}};
const keyFor=async(value:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))).map(byte=>byte.toString(16).padStart(2,'0')).join('');
export function WebSearch({store,refresh,notify,navigate}:PageProps){
  const services=(store.search||[]).filter(s=>s.data.enabled!==false),[query,setQuery]=useState(''),[serviceId,setService]=useState(''),[response,setResponse]=useState<WebSearchResponse|null>(null),[searchedQuery,setSearched]=useState(''),[busy,setBusy]=useState(false),[collecting,setCollecting]=useState(''),[error,setError]=useState('');
  const pending=useRef(new Map<string,Record<string,unknown>>());
  const collected=(result:WebSearchResult)=>(store.articles||[]).find(a=>identity(String(a.data.url||''))===identity(result.url));
  async function search(e:React.FormEvent){e.preventDefault();setBusy(true);setError('');try{
    const result=await api('search',{method:'POST',body:JSON.stringify({query,serviceId:serviceId||undefined})});
    if(!Array.isArray(result.results)||typeof result.serviceId!=='string')throw new Error('搜索响应格式不正确。');setResponse(result);setSearched(query.trim());
  }catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  async function collect(result:WebSearchResult){
    const existing=collected(result);if(existing){navigate('read',existing.id);return;}
    if(!response||collecting)return;setCollecting(result.url);
    try{
      const url=identity(result.url),now=new Date().toISOString(),service=(store.search||[]).find(s=>s.id===response.serviceId);
      const data=pending.current.get(url)||{title:result.title,url,summary:result.summary,content:result.summary,source:new URL(url).hostname,sourceType:'search',readingTopic:'网络搜索',searchQuery:searchedQuery,searchServiceId:response.serviceId,searchServiceName:service?.data.name||'',collectedAt:now,publishedAt:result.publishedAt||null,origin:'search',read:false,starred:false,later:false};pending.current.set(url,data);
      const saved=await fetch('/api/workbench/records/articles',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':'search-url:'+await keyFor(url)},body:JSON.stringify({data})});
      const body=await saved.json().catch(()=>({}));
      if(saved.status===409){const matches=await api('records/articles?q='+encodeURIComponent(url)+'&limit=50');const known=matches.items?.find((a:{data:{url?:string}})=>identity(a.data.url||'')===url);if(known){await refresh();notify('这个链接已经收录，原有内容与来源记录保留');return;}}
      if(!saved.ok)throw new Error(body.error||'收录失败，请重试。');await refresh();notify('搜索结果已收录到阅读中心，查询与服务来源已保留');
    }catch(e){await refresh().catch(()=>{});notify((e as Error).message);}finally{setCollecting('');}
  }
  return <details className="wb-search-panel"><summary className="wb-button"><MagnifyingGlass size={18}/>网络搜索 · 拓展阅读来源</summary><div style={{marginTop:18}}><Panel title="搜索外部资讯"><p className="wb-muted">使用你配置的搜索服务查询网络结果。查询只发送给本次选定服务；结果摘要不代表已阅读全文或完成事实核验。</p><form className="wb-form" onSubmit={search}><div className="wb-form-grid"><Field label="搜索词"><input value={query} required maxLength={1000} onChange={e=>setQuery(e.target.value)} placeholder="输入行业、事件或需要查证的问题"/></Field><Field label="搜索服务"><select value={serviceId} onChange={e=>setService(e.target.value)}><option value="">使用默认启用服务</option>{serviceId&&!services.some(s=>s.id===serviceId)&&<option value={serviceId}>原服务已不可用，请重新选择</option>}{services.map(s=><option value={s.id} key={s.id}>{s.data.name} · {s.data.provider||'custom'}</option>)}</select></Field></div><button className="primary" disabled={busy||!services.length}>{busy?'搜索中…':'搜索网络'}</button></form>{!services.length&&<p className="wb-muted">尚未配置启用的搜索服务。<button className="wb-text-button" onClick={()=>navigate('settings')}>前往设置</button></p>}{error&&<p className="wb-alert" role="alert">{error}</p>}{response&&<><p className="wb-muted">“{searchedQuery}” · {response.results.length} 条结果 · 来源服务 {(store.search||[]).find(s=>s.id===response.serviceId)?.data.name||response.serviceId}</p>{response.results.length?response.results.map(result=><article className="wb-list-row" key={result.url}><div><h3><a href={result.url} target="_blank" rel="noreferrer">{result.title} <ArrowSquareOut size={15}/></a></h3><p className="wb-muted">{result.summary||'服务未返回摘要，请查看原文。'}</p><small className="wb-muted">{new URL(result.url).hostname}{result.publishedAt?' · 原文日期 '+result.publishedAt:''}</small></div>{collected(result)&&<Tag>已收录</Tag>}<button className="wb-button" disabled={!!collecting} onClick={()=>collect(result)}><Plus size={17}/>{collecting===result.url?'收录中…':collected(result)?'查看素材':'收录到阅读中心'}</button></article>):<Empty title="没有匹配的搜索结果">调整查询词后重新搜索。</Empty>}</>}</Panel></div></details>;
}
