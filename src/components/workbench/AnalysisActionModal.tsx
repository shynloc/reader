'use client';
import {useRef,useState} from 'react';
import {api,type PageProps,type WBRecord} from './api';
import {Field,Modal} from './UI';
import {analysisActionLabels,type AnalysisActionTarget} from '@/lib/workbench/analysis-actions-shared';
import {accountDisplayName} from '@/lib/workbench/account-label';

const text=(value:unknown)=>typeof value==='string'?value:'';
export function AnalysisActionModal({analysis,target,store,refresh,notify,navigate,onClose}:{analysis:WBRecord;target:AnalysisActionTarget;onClose:()=>void}&Pick<PageProps,'store'|'refresh'|'notify'|'navigate'>){
  const key=useRef('analysis-action:'+crypto.randomUUID()),[title,setTitle]=useState((target==='project'?'续篇：':target==='task'?'运营行动：':'')+text(analysis.data.title)),[reason,setReason]=useState('依据「'+text(analysis.data.title)+'」形成下一步行动，保留原分析的数据边界。'),[content,setContent]=useState(text(analysis.data.body)),[accountId,setAccountId]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const metricIds=Array.isArray(analysis.data.metricIds)?analysis.data.metricIds:[],accountIds=[...new Set([text(analysis.data.accountId),...metricIds.map(id=>text((store.metrics||[]).find(metric=>metric.id===id)?.data.accountId))].filter(Boolean))],accounts=(store.accounts||[]).filter(account=>!accountIds.length||accountIds.includes(account.id));
  async function submit(event:React.FormEvent){event.preventDefault();if(busy)return;setBusy(true);setError('');try{
    const result=await api('analysis-action',{method:'POST',body:JSON.stringify({analysisId:analysis.id,revision:analysis.revision,target,title,reason,content,...(accountId?{accountId}:{}),idempotencyKey:key.current})});await refresh();notify(result.message);onClose();navigate(result.destination.page,result.destination.id);
  }catch(cause){setError(cause instanceof Error?cause.message:'行动未创建，请重试。');}finally{setBusy(false);}}
  return <Modal title={'从分析创建'+analysisActionLabels[target]} onClose={()=>{if(!busy)onClose();}}><form className="wb-form" onSubmit={submit}>
    <p className="wb-muted">依据原分析修订{analysis.revision}{analysis.data.sourceDate?' · 原来源日期 '+text(analysis.data.sourceDate):''}。修改下方行动要求不会改写原分析或原稿。</p>
    {!metricIds.length?<p className="wb-alert">这份历史分析未逐条关联指标；将保留原正文与来源日期，不自动引用今天的账号快照。</p>:analysis.data.metricEvidence?.basis==='analysis-input'?<p className="wb-muted">沿用分析中保存的{metricIds.length}份输入快照，保留当时修订、来源、口径与精度。</p>:<p className="wb-alert">原分析关联了{metricIds.length}份指标，但未记录当时版本；本次仅保存关联记录当前快照，不把它冒称原始输入，也不补选其他数据。</p>}
    <Field label="行动标题"><input value={title} maxLength={1000} required onChange={event=>setTitle(event.target.value)}/></Field>
    <Field label="为什么采取这一步"><textarea value={reason} maxLength={4000} required rows={3} onChange={event=>setReason(event.target.value)}/></Field>
    <Field label={target==='topic'?'选题角度／用户要求':target==='project'?'续篇创作要求':'待办执行要求'}><textarea value={content} maxLength={target==='task'?15000:60000} rows={7} onChange={event=>setContent(event.target.value)}/></Field>
    <Field label="行动关联账号"><select value={accountId} onChange={event=>setAccountId(event.target.value)}><option value="">{accountIds.length?'沿用原分析的账号关系':'暂不指定，不猜测账号'}</option>{accounts.map(account=><option value={account.id} key={account.id}>{accountDisplayName(account.data)}</option>)}</select></Field>
    <p className="wb-muted">{target==='task'?'只创建普通运营待办，不授权发布、不自动填写业务日期或执行排期。':target==='project'?'创建全新的续篇项目，原稿与已有平台版本保持独立。':'创建新的待筛选选题，并保留原分析与指标快照。'} 相同提交会复用原结果；来源修订冲突会明确提示。</p>
    {error&&<p className="wb-alert" role="alert">{error}</p>}<button className="primary" disabled={busy}>{busy?'正在保存…':'确认创建'+analysisActionLabels[target]}</button>
  </form></Modal>;
}
