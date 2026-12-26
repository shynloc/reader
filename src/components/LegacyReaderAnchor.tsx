'use client';
import {createContext,useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import {readerItemIdFromHash,resolveReaderAnchor,type LegacyReaderAnchorResult} from '@/lib/reader-links';

const PendingLegacyAnchor=createContext(false);
/** Pending IDs prevent the browser from jumping to a colliding local number before migration is resolved. */
export function useReaderItemAnchorId(id:number){return (useContext(PendingLegacyAnchor)?'reader-pending-item-':'item-')+id;}
export function LegacyReaderAnchor({enabled,topicSlug,date,itemIds,children}:{enabled:boolean;topicSlug:string;date:string;itemIds:number[];children:ReactNode}){
  const [pending,setPending]=useState(enabled),[notice,setNotice]=useState(''),[retryable,setRetryable]=useState(false),retry=useRef<()=>void>(()=>{});
  const itemKey=itemIds.join(',');
  const requestedLegacy=enabled&&typeof window!=='undefined'&&new URL(window.location.href).searchParams.get('legacy')==='1';
  useEffect(()=>{
    let controller:AbortController|undefined,frame=0,generation=0,disposed=false;
    function canonicalize(url:URL,target?:number,clearHash=false){
      url.pathname='/daily';url.searchParams.delete('legacy');if(target!==undefined)url.hash='item-'+target;else if(clearHash)url.hash='';
      window.history.replaceState(window.history.state,'',url.pathname+url.search+url.hash);
    }
    function scroll(id:string){cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>{frame=requestAnimationFrame(()=>document.getElementById(id)?.scrollIntoView({block:'start'}));});}
    async function locate(){
      controller?.abort();const run=++generation,url=new URL(window.location.href);
      if(!enabled){setPending(false);setNotice('');setRetryable(false);const target=readerItemIdFromHash(url.hash);if(target!==null&&itemIds.includes(target))scroll('item-'+target);return;}
      if(url.searchParams.get('legacy')!=='1'){setPending(false);const target=readerItemIdFromHash(url.hash);if(target!==null&&itemIds.includes(target))scroll('item-'+target);return;}
      const id=readerItemIdFromHash(url.hash);
      if(id===null){canonicalize(url);setPending(false);setNotice('');setRetryable(false);return;}
      controller=new AbortController();setPending(true);setNotice('正在定位旧书签中的条目…');setRetryable(false);
      try{
        const params=new URLSearchParams({topic:topicSlug,date,id:String(id)}),response=await fetch('/api/reader-legacy-anchor?'+params,{signal:controller.signal,cache:'no-store'});
        if(!response.ok)throw new Error('lookup_failed');const result=await response.json() as LegacyReaderAnchorResult;
        if(!result||!['mapped','unavailable','unmapped'].includes(result.status))throw new Error('lookup_invalid');
        if(disposed||run!==generation)return;const decision=resolveReaderAnchor(url.hash,result,itemIds);
        if(decision.kind==='target'){canonicalize(url,decision.itemId);setPending(false);setNotice('');scroll('item-'+decision.itemId);}
        else{canonicalize(url,undefined,true);setPending(false);setNotice('旧书签中的条目在这份日报中已无法定位，可能已被移除或迁移；没有跳转到同号的其他条目。');scroll('reader-legacy-anchor-notice');}
      }catch(error){if(disposed||run!==generation||(error as {name?:string}).name==='AbortError')return;setNotice('旧书签暂时无法定位，请重试。你仍可阅读本页内容。');setRetryable(true);}
    }
    retry.current=()=>{void locate();};void locate();window.addEventListener('hashchange',retry.current);
    return()=>{disposed=true;controller?.abort();cancelAnimationFrame(frame);window.removeEventListener('hashchange',retry.current);};
    // The edition's numeric IDs are sufficient; no reading/star storage is read or rewritten here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[enabled,topicSlug,date,itemKey,requestedLegacy]);
  return <PendingLegacyAnchor.Provider value={enabled&&(pending||requestedLegacy)}>
    {notice&&<div id="reader-legacy-anchor-notice" className="paper" role="status" style={{marginBottom:16,padding:'14px 18px'}}><p style={{margin:0}}>{notice}</p>{retryable&&<button type="button" className="nav-tab" style={{marginTop:8}} onClick={()=>retry.current()}>重试定位</button>}</div>}
    {children}
  </PendingLegacyAnchor.Provider>;
}
