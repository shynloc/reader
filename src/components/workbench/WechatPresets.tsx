'use client';
import React,{useEffect,useRef,useState} from 'react';
import {api,remove,save,WorkbenchApiError,type WBRecord} from './api';
import {normalizeWechatPreset,type WechatPreset} from '@/lib/workbench/wechat-preset';
import type {WechatTypography} from '@/lib/wechat-typography';
import type {ScanCoverage} from '@/lib/workbench/record-scan';
import {beginOwnerPending,clearOwnerPendingMismatch,markOwnerPendingMismatch,readOwnerPending,removeOwnerPending,type CreateAttempt} from '@/lib/workbench/wechat-preset-pending';
import {canonical} from '@/lib/workbench/idempotency-canonical';

type CreateReview={receipt:'matching'|'conflict'|'absent';receiptId:string|null;matchCount:number;matches:Array<{id:string;revision:number;theme:string}>};
const attemptIdentity=(attempt:CreateAttempt)=>canonical({ownerId:attempt.ownerId,key:attempt.key,data:attempt.data});

/** Applying copies concrete values into the draft; the preset is never a live reference. */
export function WechatPresets({items,ownerId,theme,typography,onApply,refresh,notify,coverage,loadMore}:{items:WBRecord[];ownerId?:string;theme:string;typography:WechatTypography|undefined;onApply:(preset:WechatPreset)=>void;refresh:()=>Promise<void>;notify:(value:string)=>void;coverage?:ScanCoverage;loadMore?:(kind:string)=>Promise<void>}){
  const [selected,setSelected]=useState(''),[name,setName]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[stale,setStale]=useState(false);
  const [pending,setPending]=useState<CreateAttempt|null>(null),[pendingReady,setPendingReady]=useState(false),[pendingUnreadable,setPendingUnreadable]=useState(false),[boundOwner,setBoundOwner]=useState<string|undefined>(),[identityMismatch,setIdentityMismatch]=useState(false),[mismatchPersistFailed,setMismatchPersistFailed]=useState(false);
  const [review,setReview]=useState<{attempt:string;value:CreateReview}|null>(null),[reviewAccepted,setReviewAccepted]=useState(false);
  const inFlight=useRef(false);
  const activeOwner=useRef(ownerId);activeOwner.current=ownerId;
  useEffect(()=>{setPendingReady(false);setPending(null);setPendingUnreadable(false);setIdentityMismatch(false);setMismatchPersistFailed(false);setReview(null);setReviewAccepted(false);setSelected('');setName('');setError('');setStale(false);try{if(ownerId){const saved=readOwnerPending(window.sessionStorage,ownerId);setPending(saved);setIdentityMismatch(!!saved?.identityMismatch);}}catch{setPendingUnreadable(true);}finally{setBoundOwner(ownerId);setPendingReady(true);}},[ownerId]);
  const ownerReady=!!ownerId&&boundOwner===ownerId&&pendingReady,visiblePending=ownerReady?pending:null,unreadable=ownerReady&&pendingUnreadable;
  const pendingIdentity=visiblePending?attemptIdentity(visiblePending):'',activeReview=review?.attempt===pendingIdentity?review.value:null;
  useEffect(()=>{setReview(null);setReviewAccepted(false);},[pendingIdentity]);
  const current=ownerReady?items.find(item=>item.id===selected):undefined;
  const run=async(action:()=>Promise<void>)=>{if(inFlight.current)return;inFlight.current=true;setBusy(true);setError('');try{await action();}catch(cause){const message=cause instanceof Error?cause.message:'排版预设操作失败。';setError(message);notify(message);}finally{inFlight.current=false;setBusy(false);}};
  const refreshAfterWrite=async(message:string)=>{setStale(true);try{await refresh();setStale(false);notify(message);}catch{const warning='操作已保存，但预设列表刷新失败。请重试刷新，勿重复保存。';setError(warning);notify(warning);}};
  const blocked=busy||stale||!!coverage?.changed||!ownerReady||!!visiblePending||unreadable;
  const snapshot=()=>normalizeWechatPreset({name,platform:'wechat',theme,typography:typography||null});
  const markMismatch=(attempt:CreateAttempt)=>{setIdentityMismatch(true);setReview(null);setReviewAccepted(false);try{markOwnerPendingMismatch(window.sessionStorage,attempt);return false;}catch{setMismatchPersistFailed(true);return true;}};
  const reviewCreate=async(attempt:CreateAttempt):Promise<CreateReview>=>{
    try{const result=await api('preset-create-review',{method:'POST',headers:{'X-Workbench-Expected-Owner':attempt.ownerId},body:JSON.stringify({key:attempt.key,data:attempt.data})});
      if(!result||!['matching','conflict','absent'].includes(result.receipt)||!(result.receiptId===null||typeof result.receiptId==='string')||!Number.isSafeInteger(result.matchCount)||result.matchCount<0||!Array.isArray(result.matches)||result.matches.length>20||result.matches.some((item:any)=>typeof item?.id!=='string'||!Number.isSafeInteger(item.revision)||typeof item.theme!=='string'))throw new Error('对账结果无法识别，请稍后重试。');return result as CreateReview;
    }catch(cause){if(cause instanceof WorkbenchApiError&&cause.code==='expected_owner_mismatch'&&activeOwner.current===attempt.ownerId)markMismatch(attempt);throw cause;}
  };
  const submitCreate=async(attempt:CreateAttempt)=>{
    if(!ownerId||ownerId!==attempt.ownerId)throw new Error('当前所有者与原请求不同，请以原账号登录。');
    setReview(null);setReviewAccepted(false);
    try{
      const saved=await save('formatPresets',attempt.data,undefined,attempt.key,attempt.ownerId);
      if(!saved?.id)throw new Error('服务器未返回预设记录。');
      if(!removeOwnerPending(window.sessionStorage,attempt)){if(activeOwner.current===attempt.ownerId)setError('原请求已返回，但待核对记录已变化；请重新加载核对。');return;}
      if(activeOwner.current!==attempt.ownerId)return;
      setPending(null);setSelected(saved.id);
      await refreshAfterWrite('当前排版已另存为预设。');
    }catch(cause){
      if(activeOwner.current===attempt.ownerId){const mismatch=cause instanceof WorkbenchApiError&&cause.code==='expected_owner_mismatch';const persistFailed=mismatch?markMismatch(attempt):false;const warning=mismatch?(persistFailed?'当前身份已变化，冲突锁无法保存到浏览器。请保留页面并检查存储；服务端仍会核对身份。':'当前登录身份已变化。待处理请求已保留；请重新核验身份，或以原账号重新登录后再处理。'):'创建结果尚未确认。可使用同一请求重试，或先进行人工对账；不要重复新建。';setError(warning);notify(warning);}
    }
  };
  return <section className="wb-wechat-presets" aria-label="公众号排版预设">
    <strong>可复用排版预设</strong><p className="wb-muted">保存当前颜色和排版，应用时复制到当前公众号稿；修改或删除预设不会改变已有稿件或发布任务。</p>
    {(visiblePending||unreadable)&&<div className="wb-alert" role="alert"><p>{visiblePending?(identityMismatch?'当前登录身份已变化；待处理请求已保留。请重新核验身份，或以原账号重新登录后再处理。':`“${String(visiblePending.data.name||'未命名')}”的创建结果尚未确认。请使用同一请求重试；同一所有者与数据库且回执保留时不会重复创建。`):'待核对记录无法安全读取，已暂停写入，请检查浏览器存储。'}</p>{mismatchPersistFailed&&<p>身份冲突锁无法保存到浏览器；刷新后可能丢失锁状态。请保留页面并检查存储，服务端仍会核对每次请求的身份。</p>}{visiblePending&&<div className="wb-actions">{identityMismatch?<button type="button" disabled={busy} onClick={()=>void run(async()=>{const status=await api('auth/status');if(!status.authenticated||status.user?.id!==visiblePending.ownerId)throw new Error('当前登录账号仍与原请求不同，请以原账号登录。');clearOwnerPendingMismatch(window.sessionStorage,visiblePending);if(activeOwner.current===visiblePending.ownerId){setIdentityMismatch(false);setMismatchPersistFailed(false);setError('');notify('原账号身份已核验，可以继续处理待确认请求。');}})}>重新核验身份</button>:<><button type="button" disabled={busy} onClick={()=>void run(()=>submitCreate(visiblePending))}>重试原创建请求</button><button type="button" disabled={busy} onClick={()=>void run(async()=>{const next=await reviewCreate(visiblePending);if(activeOwner.current===visiblePending.ownerId){setReview({attempt:attemptIdentity(visiblePending),value:next});setReviewAccepted(false);}})}>人工对账</button></>}</div>}{visiblePending&&activeReview&&!identityMismatch&&<div className="wb-stack"><strong>原请求</strong><p>请求标识：{visiblePending.key}</p><pre className="wb-pre">{JSON.stringify(visiblePending.data,null,2)}</pre><p>回执：{activeReview.receipt==='matching'?'已找到匹配回执':activeReview.receipt==='conflict'?'同一标识存在不同内容的回执':'未找到回执'}{activeReview.receiptId?' · 记录 '+activeReview.receiptId:''}</p><p>当前同名预设 {activeReview.matchCount} 条{activeReview.matchCount>activeReview.matches.length?'（仅显示前 '+activeReview.matches.length+' 条）':''}。</p>{activeReview.matches.map(item=><p key={item.id}>{item.id} · 修订 {item.revision} · {item.theme}</p>)}<p>这只是当前时点的只读检查。没有回执也不能排除原请求仍在执行或稍后提交；解除本地锁后再次新建可能产生重复。此操作不会删除服务器记录或回执。</p><label className="wb-check"><input type="checkbox" checked={reviewAccepted} disabled={busy} onChange={event=>setReviewAccepted(event.target.checked)}/>我已核对请求和当前结果，理解原请求可能随后提交及重新新建可能重复，同意解除此请求的本地锁。</label><button type="button" disabled={busy||!reviewAccepted} onClick={()=>void run(async()=>{const latest=await reviewCreate(visiblePending);if(activeOwner.current!==visiblePending.ownerId)throw new Error('当前所有者已变化。');if(JSON.stringify(latest)!==JSON.stringify(activeReview)){setReview({attempt:attemptIdentity(visiblePending),value:latest});setReviewAccepted(false);throw new Error('对账结果已变化，请重新核对并确认。');}if(!removeOwnerPending(window.sessionStorage,visiblePending))throw new Error('待核对记录已变化，未解除锁定。');setPending(null);setReview(null);setReviewAccepted(false);setStale(true);notify('已解除此请求的本地锁；服务器记录和回执保持原样。');})}>确认解除此请求的本地锁</button></div>}</div>}
    {(stale||coverage?.changed||coverage?.hasMore)&&<p className="wb-alert">预设列表{stale||coverage?.changed?'需要重新刷新。':'尚未全部加载。'}{(stale||coverage?.changed)&&<button type="button" disabled={busy} onClick={()=>void run(async()=>{await refresh();setStale(false);notify('预设列表已刷新。');})}>重试刷新</button>}{coverage?.hasMore&&!coverage.changed&&!stale&&loadMore&&<button type="button" disabled={busy} onClick={()=>void run(()=>loadMore('formatPresets'))}>继续加载</button>}</p>}
    <label className="wb-field"><span>已保存预设</span><select value={current?selected:''} disabled={blocked} onChange={event=>{const id=event.target.value;setSelected(id);setName(String(items.find(item=>item.id===id)?.data.name||''));}}><option value="">选择预设</option>{ownerReady&&items.map(item=><option key={item.id} value={item.id}>{String(item.data.name||'未命名预设')}</option>)}</select></label>
    <div className="wb-actions"><button type="button" disabled={blocked||!current} onClick={()=>{try{onApply(normalizeWechatPreset(current!.data));notify('排版已应用到当前稿件，请保存稿件。');}catch(cause){setError(cause instanceof Error?cause.message:'预设无效。');}}}>应用到当前稿</button><button type="button" disabled={blocked||!current} onClick={()=>void run(async()=>{if(!current||!window.confirm('删除此排版预设？已应用的稿件和发布任务不会改变。'))return;await remove('formatPresets',current);setSelected('');setName('');await refreshAfterWrite('排版预设已删除。');})}>删除预设</button></div>
    <label className="wb-field"><span>预设名称</span><input value={ownerReady?name:''} maxLength={100} disabled={blocked} onChange={event=>setName(event.target.value)} placeholder="例如：公众号日常排版"/></label>
    <div className="wb-actions"><button type="button" disabled={blocked||!name.trim()||!ownerId} onClick={()=>void run(async()=>{if(!ownerId)throw new Error('当前所有者身份不可用。');const attempt={key:crypto.randomUUID(),ownerId,data:snapshot()};try{beginOwnerPending(window.sessionStorage,attempt);}catch(cause){try{setPending(readOwnerPending(window.sessionStorage,ownerId));}catch{setPendingUnreadable(true);}throw cause;}setPending(attempt);await submitCreate(attempt);})}>保存为新预设</button><button type="button" disabled={blocked||!name.trim()||!current} onClick={()=>void run(async()=>{if(!current)return;const saved=await save('formatPresets',normalizeWechatPreset({...current.data,name}),current);setSelected(saved.id);await refreshAfterWrite('预设已重命名。');})}>仅重命名</button><button type="button" disabled={blocked||!name.trim()||!current} onClick={()=>void run(async()=>{if(!current)return;const saved=await save('formatPresets',snapshot(),current);setSelected(saved.id);await refreshAfterWrite('预设已更新；已有稿件不受影响。');})}>用当前排版更新选中预设</button></div>
    {error&&<p className="wb-alert danger" role="alert">{error}</p>}
  </section>;
}
