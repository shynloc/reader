'use client';
import {useState} from 'react';
import {Field,Modal} from './UI';
import {save,type WBRecord} from './api';
import {accountDisplayName} from '@/lib/workbench/account-label';
import {accountOnlyMetricKeys,resolveCaptureAssociation,type MetricCaptureReview} from '@/lib/workbench/metrics-capture-shared';
import {normalizeMetricNumber} from '@/lib/workbench/metric-import-numbers';
import {normalizedMetricPlatform} from '@/lib/workbench/metric-comparison';

const names:Record<string,string>={followers:'粉丝',views:'阅读 / 浏览',likes:'点赞',comments:'评论',shares:'分享',revenue:'收入'};
type Kind=MetricCaptureReview['associationKind'];
export function ManualMetricEntry({store,ownerId,initialAccount,initialTask,refresh,notify,onClose}:{store:Record<string,WBRecord[]>;ownerId?:string;initialAccount?:string;initialTask?:WBRecord;refresh:()=>Promise<void>;notify:(message:string)=>void;onClose:()=>void}){
 const [account,setAccount]=useState(initialTask?.data.accountId||initialAccount||''),[kind,setKind]=useState<Kind>(initialTask?'task':'account'),[associationId,setAssociationId]=useState(initialTask?.id||''),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const bucket=kind==='task'?'tasks':kind==='variant'?'variants':'projects';
 const selectedAccount=(store.accounts||[]).find(row=>row.id===account);
 const matchesAssociation=(row:WBRecord)=>{
   if(!selectedAccount||(kind==='task'&&row.data.type!=='publish')||(row.data.accountId&&row.data.accountId!==account))return false;
   if(kind==='project')return !Array.isArray(row.data.accountIds)||!row.data.accountIds.length||row.data.accountIds.includes(account);
   const variant=kind==='task'?(store.variants||[]).find(item=>item.id===row.data.variantId):row;
   if(variant?.data.accountId&&variant.data.accountId!==account)return false;
   const platforms=[row.data.platform,variant?.data.platform].map(normalizedMetricPlatform).filter(Boolean),accountPlatform=normalizedMetricPlatform(selectedAccount.data.platform);
   return platforms.length?!!accountPlatform&&platforms.every(platform=>platform===accountPlatform):!!row.data.accountId;
 };
 const options=(store[bucket]||[]).filter(matchesAssociation);
 async function submit(event:React.FormEvent<HTMLFormElement>){event.preventDefault();if(busy)return;const form=new FormData(event.currentTarget);setBusy(true);setError('');try{
   if(!ownerId)throw new Error('当前所有者身份尚未确认，请刷新后重试。');
   if(!selectedAccount)throw new Error('所选账号未载入或已移除，请刷新后重试。');
   if(kind!=='account'&&kind!=='external'&&!options.some(row=>row.id===associationId))throw new Error('所选内容关联不存在、账号或平台不匹配，请重新选择。');
   const keys=Object.keys(names).filter(key=>form.get(key)!==null&&String(form.get(key)).trim()!=='');
   if(!keys.length)throw new Error('至少填写一个实际指标；未知数据请留空。');
   if(kind!=='account'&&keys.some(key=>accountOnlyMetricKeys.has(key)))throw new Error('粉丝等账号总量不能作为单条内容指标。');
   const values=Object.fromEntries(keys.map(key=>{const raw=String(form.get(key)),parsed=normalizeMetricNumber(raw);return [key,parsed.preserved?raw:parsed.value];}));
   const association=resolveCaptureAssociation(kind,associationId,String(form.get('contentUrl')||''),account,store);
   await save('metrics',{accountId:account,asOf:form.get('asOf'),period:form.get('period'),scope:form.get('scope'),source:'手工录入',values,metricLevels:Object.fromEntries(keys.map(key=>[key,kind==='account'?'account':'content'])),...association,...(kind!=='account'?{contentTitle:String(form.get('contentTitle')||'').trim()}:{}),note:form.get('note')},undefined,undefined,ownerId);
   await refresh();onClose();notify('数据快照已保存');
 }catch(reason){setError((reason as Error).message);}finally{setBusy(false);}}
 return <Modal title="录入真实数据快照" onClose={()=>{if(!busy)onClose();}} lockClose={busy}><form className="wb-form" onSubmit={submit}>
  <p className="wb-muted">数字默认标为未核实；无法无损表示的数字保留原文。保存后可在更正界面逐项声明输入无损。</p>
  <Field label="账号"><select name="accountId" required value={account} onChange={e=>{setAccount(e.target.value);setAssociationId('');}}><option value="">选择账号</option>{(store.accounts||[]).map(a=><option key={a.id} value={a.id}>{accountDisplayName(a.data)}</option>)}</select></Field>
  <Field label="快照关联"><select value={kind} onChange={e=>{setKind(e.target.value as Kind);setAssociationId('');}}><option value="account">账号总量</option><option value="task">单条内容：发布任务</option><option value="variant">单条内容：平台稿</option><option value="project">内容：创作项目</option><option value="external">单条内容：外部链接</option></select></Field>
  {kind!=='account'&&kind!=='external'&&<Field label="选择具体内容关联"><select required value={associationId} onChange={e=>setAssociationId(e.target.value)}><option value="">选择已载入记录</option>{options.map(row=><option key={row.id} value={row.id}>{row.data.snapshot?.title||row.data.title||row.id}{row.data.status?' · '+row.data.status:''}</option>)}</select></Field>}
  {kind!=='account'&&<Field label="内容标题（可选）"><input name="contentTitle" defaultValue={initialTask?.data.snapshot?.title||initialTask?.data.title||''} maxLength={500}/></Field>}
  {kind==='external'&&<Field label="单条内容链接"><input name="contentUrl" type="url" required maxLength={2000}/></Field>}
  <Field label="业务日期"><input name="asOf" type="date" required/></Field><Field label="统计周期"><input name="period" placeholder="例如：过去7天、3M或观测时点"/></Field><Field label="指标口径"><input name="scope" placeholder="例如：全站、认证视图、合格 Home Timeline"/></Field>
  <div className="wb-form-grid">{Object.keys(names).filter(key=>kind==='account'||!accountOnlyMetricKeys.has(key)).map(key=><Field key={key} label={names[key]}><input type="number" min="0" step="any" name={key} placeholder="未提供则留空"/></Field>)}</div>
  <Field label="来源与备注"><textarea name="note" rows={3}/></Field>{error&&<p className="wb-alert" role="alert">{error}</p>}<button disabled={busy} className="primary">{busy?'保存中…':'保存快照'}</button>
 </form></Modal>;
}
