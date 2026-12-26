'use client';
import {useEffect,useMemo,useRef,useState} from 'react';
import {download,save,type WBRecord} from './api';
import {recordCoverageComplete,type ScanCoverage} from '@/lib/workbench/record-scan';
import {normalizedFeedUrl,OPML_MAX_BYTES,parseOpml,serializeOpml,sourceToOpmlFeed,type OpmlEntry} from '@/lib/workbench/opml';

type SourceData={name:string;url:string;readingTopic:string;enabled:false;type:'rss';status:'pending';lastSyncedAt:null;lastError:null};
type Pending={ownerId:string;key:string;data:SourceData};
type Result={status:'待导入'|'已导入'|'已存在'|'文件内重复'|'无效'|'结果待确认'|'未执行';message?:string};
const storageKey=(owner:string)=>'reader-opml-pending-v1:'+encodeURIComponent(owner);
const validPending=(v:any,owner:string):v is Pending=>!!v&&typeof v==='object'&&v.ownerId===owner&&typeof v.key==='string'&&/^[a-f0-9-]{36}$/i.test(v.key)&&!!v.data&&typeof v.data==='object'&&typeof v.data.name==='string'&&v.data.name.length>0&&v.data.name.length<=300&&typeof v.data.url==='string'&&normalizedFeedUrl(v.data.url)===v.data.url&&typeof v.data.readingTopic==='string'&&v.data.readingTopic.length<=300&&v.data.enabled===false&&v.data.type==='rss'&&v.data.status==='pending'&&v.data.lastSyncedAt===null&&v.data.lastError===null;
const snapshot=(items:WBRecord[])=>JSON.stringify(items.map(item=>[item.id,item.revision,item.data.url]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
export function OpmlSubscriptions({sources,ownerId,coverage,refresh,refreshStrict,notify,onBusyChange,disabled=false}:{sources:WBRecord[];ownerId?:string;coverage?:Record<string,ScanCoverage>;refresh:()=>Promise<void>;refreshStrict?:()=>Promise<void>;notify:(message:string)=>void;onBusyChange:(busy:boolean)=>void;disabled?:boolean}){
  const [entries,setEntries]=useState<OpmlEntry[]>([]),[fileName,setFileName]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false),[pending,setPending]=useState<Pending|null>(null),[unreadable,setUnreadable]=useState(false),[boundOwner,setBoundOwner]=useState<string>(),[results,setResults]=useState<Result[]|null>(null),[previewSnapshot,setPreviewSnapshot]=useState('');
  const activeOwner=useRef(ownerId),mounted=useRef(true),latestSources=useRef(sources),latestCoverage=useRef(coverage),selectionGeneration=useRef(0);activeOwner.current=ownerId;latestSources.current=sources;latestCoverage.current=coverage;
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;selectionGeneration.current++;};},[]);
  useEffect(()=>{selectionGeneration.current++;setPending(null);setUnreadable(false);setBoundOwner(undefined);setEntries([]);setResults(null);setError('');if(!ownerId)return;try{const raw=sessionStorage.getItem(storageKey(ownerId));if(raw){const parsed=JSON.parse(raw);if(!validPending(parsed,ownerId))throw Error('invalid');setPending(parsed);}}catch{setUnreadable(true);}setBoundOwner(ownerId);},[ownerId]);
  const complete=recordCoverageComplete(coverage,'sources'),ownerReady=!!ownerId&&boundOwner===ownerId;
  const preview=useMemo(()=>{const existing=new Set(sources.map(s=>normalizedFeedUrl(s.data.url)).filter(Boolean)),seen=new Set<string>();return entries.map(item=>{if(item.error)return {status:'无效' as const,message:item.error};if(seen.has(item.url))return {status:'文件内重复' as const};seen.add(item.url);return existing.has(item.url)?{status:'已存在' as const}:{status:'待导入' as const};});},[entries,sources]);
  const fresh=previewSnapshot===snapshot(sources),ready=ownerReady&&complete&&fresh&&!pending&&!unreadable&&!busy&&!disabled;
  async function choose(file?:File){if(!file)return;const owner=ownerId,generation=++selectionGeneration.current;setEntries([]);setResults(null);setError('');try{if(file.size>OPML_MAX_BYTES)throw Error('文件超过 1 MB 限制。');const value=await file.text();const next=parseOpml(value);if(!mounted.current||activeOwner.current!==owner||selectionGeneration.current!==generation)return;setEntries(next);setFileName(file.name);setPreviewSnapshot(snapshot(latestSources.current));}catch(e){if(mounted.current&&activeOwner.current===owner&&selectionGeneration.current===generation)setError(e instanceof Error?e.message:'无法读取文件。');}}
  function exportFile(){try{if(!complete)throw Error('订阅列表尚未完整载入或已变化，请先加载全部并刷新。');const content=serializeOpml(sources.map(s=>sourceToOpmlFeed(s.data)));download('reader-subscriptions.opml',content,'text/x-opml;charset=utf-8');notify('订阅清单已导出。');}catch(e){setError(e instanceof Error?e.message:'导出失败。');}}
  async function send(attempt:Pending){
    if(activeOwner.current!==attempt.ownerId)throw Error('当前身份已变化，请使用原账号继续。');
    const item=await save('sources',attempt.data,undefined,attempt.key,attempt.ownerId);
    if(!item||typeof item.id!=='string')throw Error('服务器没有返回有效记录，请核对原请求。');
    if(activeOwner.current!==attempt.ownerId)throw Error('身份已变化，请使用原账号继续核对。');
    const raw=sessionStorage.getItem(storageKey(attempt.ownerId));if(raw!==JSON.stringify(attempt))throw Error('待核对请求已变化，未解除锁定。');
    sessionStorage.removeItem(storageKey(attempt.ownerId));return item;
  }
  async function retry(){if(!pending||!ownerReady||busy||disabled)return;setBusy(true);onBusyChange(true);setError('');try{await send(pending);if(mounted.current&&activeOwner.current===pending.ownerId){setPending(null);setEntries([]);setResults(null);try{await (refreshStrict||refresh)();if(activeOwner.current===pending.ownerId)notify('原订阅请求已确认；请重新预览文件后处理剩余订阅。');}catch{if(activeOwner.current===pending.ownerId)setError('原订阅请求已确认，但列表刷新失败；请手动刷新核对。');}}}catch(e){if(mounted.current&&activeOwner.current===pending.ownerId)setError('原请求结果仍未确认：'+(e instanceof Error?e.message:'请稍后重试。'));}finally{if(mounted.current){setBusy(false);onBusyChange(false);}}}
  async function start(){
    if(!ready||!ownerId||!preview.some(row=>row.status==='待导入'))return;
    const owner=ownerId,base:Result[]=preview.map(row=>({...row})),sourceSnapshot=previewSnapshot;setResults(base);setError('');setBusy(true);onBusyChange(true);
    try{
      for(let i=0;i<entries.length;i++){
        if(base[i].status!=='待导入')continue;
        if(!mounted.current||activeOwner.current!==owner||snapshot(latestSources.current)!==sourceSnapshot||!recordCoverageComplete(latestCoverage.current,'sources')){base[i]={status:'未执行',message:'身份或来源列表已变化，请重新预览。'};break;}
        const item=entries[i],attempt:Pending={ownerId:owner,key:crypto.randomUUID(),data:{name:item.name,url:item.url,readingTopic:item.readingTopic,enabled:false,type:'rss',status:'pending',lastSyncedAt:null,lastError:null}};
        try{
          if(sessionStorage.getItem(storageKey(owner))!==null)throw Error('已有待核对的订阅请求。');
          const raw=JSON.stringify(attempt);sessionStorage.setItem(storageKey(owner),raw);if(sessionStorage.getItem(storageKey(owner))!==raw)throw Error('无法保存待核对请求。');
        }catch(e){base[i]={status:'未执行',message:e instanceof Error?e.message:'无法保存待核对请求。'};if(mounted.current)setUnreadable(true);break;}
        try{await send(attempt);base[i]={status:'已导入'};}catch(e){base[i]={status:'结果待确认',message:e instanceof Error?e.message:'请求结果未知。'};if(mounted.current&&activeOwner.current===owner)setPending(attempt);break;}
        if(mounted.current&&activeOwner.current===owner)setResults([...base]);
      }
      for(let i=0;i<base.length;i++)if(base[i].status==='待导入')base[i]={status:'未执行'};
      if(mounted.current&&activeOwner.current===owner){setResults([...base]);try{await (refreshStrict||refresh)();}catch{if(mounted.current&&activeOwner.current===owner)setError('列表刷新失败，请手动刷新核对。');}if(mounted.current&&activeOwner.current===owner)notify('OPML 导入已结束，请查看逐项结果。');}
    }finally{if(mounted.current){setBusy(false);onBusyChange(false);}}
  }
  return <section className="wb-stack" aria-label="OPML 订阅迁移"><h3>导入或导出订阅（OPML）</h3><p className="wb-muted">仅处理订阅名称、地址和分组；导入后默认暂停，不会立即抓取。启停状态与历史文章不包含在 OPML 中。</p><div className="wb-actions"><label className="wb-button">选择 OPML 文件<input type="file" aria-label="选择 OPML 文件" accept=".opml,.xml,text/xml,application/xml" disabled={disabled||busy||!ownerReady||!!pending||unreadable} onChange={event=>{void choose(event.target.files?.[0]);event.target.value='';}}/></label><button type="button" className="wb-button" disabled={disabled||busy||!complete||!ownerReady} onClick={exportFile}>导出全部订阅</button></div>
    {!complete&&<p role="status">订阅列表尚未完整载入或已变化；请继续加载或刷新后再导入／导出。</p>}
    {unreadable&&<p role="alert">待核对请求无法读取；已暂停导入，请检查浏览器会话存储。</p>}
    {pending&&<div className="wb-alert" role="alert"><p>订阅“{pending.data.name}”的创建结果尚未确认。原请求已保存到此浏览器会话，请以同一账号重试原请求。仅在同一数据库且原回执仍保留时，该重试才可避免重复。</p><p>{pending.data.url}</p><button type="button" className="wb-button" disabled={disabled||busy||!ownerReady} onClick={()=>void retry()}>重试原请求</button></div>}
    {error&&<p role="alert">{error}</p>}
    {entries.length>0&&<><p>预览：{fileName} · {entries.length} 条。重复检查仅覆盖当前已载入列表，其他会话或 Agent 并发新增可能造成重复。分类层级会合并为阅读主题；导入前不会请求订阅地址。</p>{!fresh&&<p role="status">订阅列表已变化，请重新选择文件以核对。</p>}<div style={{maxHeight:320,overflow:'auto'}}><table><thead><tr><th>订阅</th><th>阅读主题</th><th>结果</th></tr></thead><tbody>{entries.map((entry,i)=><tr key={entry.index}><td><strong>{entry.name||'未命名'}</strong><br/>{entry.url}</td><td>{entry.readingTopic||'未分类'}</td><td>{(results||preview)[i].status}{(results||preview)[i].message?'：'+(results||preview)[i].message:''}</td></tr>)}</tbody></table></div><button type="button" className="primary" disabled={!ready||!!results||!preview.some(row=>row.status==='待导入')} onClick={()=>void start()}>确认导入 {preview.filter(row=>row.status==='待导入').length} 条</button></>}
  </section>;
}
