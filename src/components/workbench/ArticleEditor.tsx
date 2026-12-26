'use client';
import {useEffect,useRef,useState} from 'react';
import {Field,Modal} from './UI';
import {save,type PageProps,type WBRecord} from './api';
import {metricDateInfo} from '@/lib/workbench/metrics-date';
import {getArticleEditDraft,setArticleEditDraft,subscribeArticleEditDraft,type ArticleEditFields} from './article-edit-drafts';

type Fields=ArticleEditFields;
const fields=(item:WBRecord):Fields=>{const data=item.data,text=(value:unknown)=>typeof value==='string'?value:'';return {title:text(data.title),url:text(data.url),source:text(data.source),readingTopic:text(data.readingTopic||data.topic||data.category),summary:text(data.summary),content:text(data.content||data.body||data.note),publishedAt:text(data.publishedAt)};};
/** Edits only explicit text fields. Provenance, flags and linked records remain intact. */
export function ArticleEditor({item,ownerId,refresh,notify,onClose,onSaved,registerLeaveGuard}:{item:WBRecord;ownerId?:string;refresh:()=>Promise<void>;notify:(message:string)=>void;onClose:()=>void;onSaved:(item:WBRecord)=>void;registerLeaveGuard?:PageProps['registerLeaveGuard']}){
 const remembered=ownerId?getArticleEditDraft(ownerId,item.id):undefined,recovered=useRef(!!remembered),base=useRef(remembered?.base||item),initial=useRef(fields(base.current)),[draft,setDraft]=useState<Fields>(remembered?.values||initial.current),[busy,setBusy]=useState(false),[error,setError]=useState(''),[stored,setStored]=useState(remembered);
 const current=useRef({ownerId,draft,busy}),mounted=useRef(true);current.current={ownerId,draft,busy};
 const dirty=()=>JSON.stringify(current.current.draft)!==JSON.stringify(initial.current);
 const clear=()=>{if(ownerId)setArticleEditDraft(ownerId,item.id,undefined);};
 const isPending=()=>!!ownerId&&getArticleEditDraft(ownerId,item.id)?.status==='pending';
 const allowClose=()=>{if(current.current.busy){setError('正在保存，请等待结果后再关闭。');return false;}if(isPending())return true;if(stored?.status!=='confirmed'&&dirty()&&!window.confirm('放弃尚未保存的素材修改？'))return false;clear();return true;};
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 useEffect(()=>{if(!ownerId)return;return subscribeArticleEditDraft(ownerId,item.id,()=>{if(mounted.current)setStored(getArticleEditDraft(ownerId,item.id));});},[ownerId,item.id]);
 useEffect(()=>registerLeaveGuard?.(()=>{if(current.current.busy)throw new Error('素材正在保存，请等待结果。');if(isPending())return;if(getArticleEditDraft(ownerId||'',item.id)?.status!=='confirmed'&&dirty()&&!window.confirm('放弃尚未保存的素材修改并离开？'))throw new Error('已保留当前素材修改。');clear();}),[registerLeaveGuard,ownerId,item.id]);
 useEffect(()=>{const guard=(event:BeforeUnloadEvent)=>{if(dirty()||current.current.busy){event.preventDefault();event.returnValue='';}};window.addEventListener('beforeunload',guard);return()=>window.removeEventListener('beforeunload',guard);},[]);
 async function submit(event:React.FormEvent<HTMLFormElement>){event.preventDefault();if(current.current.busy||isPending()||stored?.status==='confirmed')return;const capturedOwner=ownerId;if(!capturedOwner){setError('当前身份尚未确认，请刷新后重试。');return;}
  const patch:Record<string,string>={};for(const key of Object.keys(initial.current) as (keyof Fields)[])if(key!=='url'&&draft[key]!==initial.current[key])patch[key]=draft[key];
  if(!draft.title.trim()){setError('请填写素材标题。');return;}
  if(Object.hasOwn(patch,'readingTopic')&&!patch.readingTopic.trim()&&(base.current.data.topic||base.current.data.category)){setError('此素材保留了旧主题字段，留空会回退到旧主题。请填写新主题或“未分类”；旧来源记录会保留。');return;}
  if(Object.hasOwn(patch,'content')&&!patch.content.trim()&&(base.current.data.body||base.current.data.note)){setError('此素材保留了旧正文或笔记，留空会回退到旧内容。请填写新的正文；旧记录会保留。');return;}
  if(patch.publishedAt&&metricDateInfo({sourceDate:patch.publishedAt}).kind!=='business'){setError('发布时间无效，请输入有效日期或带时区的日期时间。');return;}
  if(!Object.keys(patch).length){clear();onClose();return;}const attempt=crypto.randomUUID();setArticleEditDraft(capturedOwner,item.id,{base:base.current,values:draft,status:'pending',attempt});setBusy(true);setError('');
  try{const updated=await save('articles',patch,base.current,undefined,capturedOwner);const sameOwner=mounted.current&&current.current.ownerId===capturedOwner;if(getArticleEditDraft(capturedOwner,item.id)?.attempt===attempt)setArticleEditDraft(capturedOwner,item.id,sameOwner?undefined:{base:base.current,values:draft,status:'confirmed'});if(!sameOwner)return;
   let message='素材已更新。';try{await refresh();}catch{message='素材已保存，但列表刷新失败，请稍后刷新。';}if(mounted.current&&current.current.ownerId===capturedOwner){onSaved({...updated,collectionOrigins:item.collectionOrigins});notify(message);}
  }catch(e){if(getArticleEditDraft(capturedOwner,item.id)?.attempt===attempt)setArticleEditDraft(capturedOwner,item.id,{base:base.current,values:draft,status:'unconfirmed'});if(mounted.current&&current.current.ownerId===capturedOwner)setError('保存未确认，修改仍保留。'+(e instanceof Error?e.message:'请重试。')+' 请刷新核对；如原修订已变化，再次保存会被拒绝。');}
  finally{if(mounted.current&&current.current.ownerId===capturedOwner)setBusy(false);}
 }
 const update=(key:keyof Fields,value:string)=>{const next={...current.current.draft,[key]:value};current.current.draft=next;setDraft(next);if(ownerId)setArticleEditDraft(ownerId,item.id,JSON.stringify(next)===JSON.stringify(initial.current)?undefined:{base:base.current,values:next,status:'editing'});};
 const inputDisabled=busy||stored?.status==='pending'||stored?.status==='confirmed';
 return <Modal title="编辑阅读素材" onClose={()=>{if(allowClose())onClose();}} lockClose={busy}><form className="wb-form" onSubmit={submit}>
  <p className="wb-muted">只修改工作台中的主记录，不修改原网站。按当前修订保存，采集来源、阅读状态和选题关联保持不变；已有创作项目的资料快照不会自动改写。</p>
  {stored&&(stored.status!=='editing'||recovered.current)&&<p role="status" className="wb-muted">{stored.status==='pending'?'之前的保存仍在等待结果；可关闭并稍后回来核对，草稿只在原账号本次页面会话中保留。':stored.status==='confirmed'?'之前的保存已确认，请关闭并刷新素材查看结果。':stored.status==='unconfirmed'?'之前的保存结果未确认，请先刷新核对；再次保存仍使用原修订，不会覆盖新内容。':item.revision!==base.current.revision?'已恢复本次会话的草稿；素材修订已变化，请复制并核对，保存时会拒绝覆盖。':'已恢复原账号本次会话中的未保存草稿。'}</p>}
  <Field label="标题"><input name="title" required maxLength={1000} value={draft.title} disabled={inputDisabled} onChange={e=>update('title',e.target.value)}/></Field>
  <div className="wb-form-grid"><Field label="原文链接（保留采集身份）"><input name="url" value={draft.url} readOnly/><small>原链接用于采集去重，不能在此修改；需要不同链接时可新增独立素材。</small></Field><Field label="来源名称（工作台主记录）"><input name="source" value={draft.source} disabled={inputDisabled} onChange={e=>update('source',e.target.value)}/></Field><Field label="阅读主题（工作台主记录）"><input name="readingTopic" value={draft.readingTopic} disabled={inputDisabled} onChange={e=>update('readingTopic',e.target.value)}/></Field><Field label="原文发布时间"><input name="publishedAt" value={draft.publishedAt} disabled={inputDisabled} onChange={e=>update('publishedAt',e.target.value)} placeholder="例如 2026-10-30 或带时区的时间"/></Field></div>
  <Field label="摘要"><textarea name="summary" rows={3} value={draft.summary} disabled={inputDisabled} onChange={e=>update('summary',e.target.value)}/></Field><Field label="正文或素材笔记"><textarea name="content" rows={10} value={draft.content} disabled={inputDisabled} onChange={e=>update('content',e.target.value)}/><small>正文为空时，阅读详情会显示已有摘要；历史 body／note 字段保持不变。</small></Field>
  {error&&<p role="alert" className="wb-alert">{error}</p>}<button type="submit" className="primary" disabled={inputDisabled}>{busy||stored?.status==='pending'?'保存中…':'保存素材修改'}</button>
 </form></Modal>;
}
