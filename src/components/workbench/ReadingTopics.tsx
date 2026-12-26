'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowSquareOut, BookOpen, Check, Clock, FunnelSimple, Plus, Rss, Star } from '@phosphor-icons/react';
import { Empty, Field, Modal, Panel, Tag } from './UI';
import {WebSearch} from './WebSearch';
import {AnalysisEvidence} from './AnalysisEvidence';
import {OpmlSubscriptions} from './OpmlSubscriptions';
import {ArticleEditor} from './ArticleEditor';
import { api, remove, save, type PageProps, type WBRecord } from './api';
import {topicBriefFields,topicBriefPatch,topicBriefValues,type TopicBriefValues} from '@/lib/workbench/topic-brief';
import {articleHasSourceType,articleReadingTopics,articleSourceIds,articleSourceLabels} from '@/lib/workbench/article-sources-shared';
import {recordCoverageComplete} from '@/lib/workbench/record-scan';

const text = (value: unknown) => typeof value === 'string' ? value : value == null ? '' : String(value);
const articleTopic = (a: WBRecord) => articleReadingTopics(a).join(' · ')||'未分类';
const articleBody = (a: WBRecord) => text(a.data.content || a.data.body || a.data.summary || a.data.note);
const sourceName = (a: WBRecord, sources: WBRecord[]) => articleSourceLabels(a,sources).join(' / ')||'手工素材';
const displayTime = (raw: unknown) => { const value=text(raw); if(!value)return '未提供'; const date=new Date(value);return Number.isNaN(date.valueOf())?value:date.toLocaleString('zh-CN',{hour12:false}); };
const safeUrl = (raw: unknown) => { try { const url=new URL(text(raw));return ['http:','https:'].includes(url.protocol)?url.href:null;}catch{return null;} };
const scanComplete=recordCoverageComplete;
const statuses: Record<string,string> = {pending:'待筛选',selected:'已选定',creating:'创作中',completed:'已完成',archived:'暂存'};
const priorities: Record<string,string> = {high:'高优先级',normal:'普通优先级',low:'低优先级'};

export function ReadingPage({ store, refresh, refreshStrict, ownerId, notify, navigate, selection, coverage, loadMore, registerLeaveGuard }: PageProps) {
  const articles=store.articles || [],sources=store.sources || [],topics=store.topics || [];
  const [articlePage,setArticlePage]=useState(1);
  const [query,setQuery]=useState(''),[view,setView]=useState('all'),[topic,setTopic]=useState('all'),[source,setSource]=useState('all');
  const [detail,setDetail]=useState<WBRecord|null>(null),[editing,setEditing]=useState<WBRecord|null>(null),[readPending,setReadPending]=useState<string[]>([]),[manual,setManual]=useState(false),[sourceModal,setSourceModal]=useState(false),[busy,setBusy]=useState(false),[opmlBusy,setOpmlBusy]=useState(false);
  const [editingSource,setEditingSource]=useState<WBRecord|null>(null),[sourceTests,setSourceTests]=useState<Record<string,{ok:boolean;message:string}>>({});
  const detailRef=useRef<WBRecord|null>(null),detailOwner=useRef(ownerId),detailGeneration=useRef(0),activeOwner=useRef(ownerId),previousOwner=useRef(ownerId),pendingReads=useRef(new Set<string>());activeOwner.current=ownerId;
  function showDetail(item:WBRecord|null){detailGeneration.current++;detailOwner.current=ownerId;detailRef.current=item;setDetail(item);}
  const seenSourceSelection=useRef('');
  useEffect(()=>{if(!selection||seenSourceSelection.current===selection)return;if(selection==='rss'||sources.some(item=>item.id===selection)){seenSourceSelection.current=selection;setSourceModal(true);}},[selection,sources]);
  const seenArticle=useRef('');
  useEffect(()=>{if(previousOwner.current!==ownerId){previousOwner.current=ownerId;seenArticle.current='';seenSourceSelection.current='';setEditing(null);setEditingSource(null);setSourceTests({});showDetail(null);}},[ownerId]);
  useEffect(()=>{if(selection&&seenArticle.current!==selection&&!editing){const found=articles.find(a=>a.id===selection);if(found){seenArticle.current=selection;showDetail(found);}}},[selection,articles,editing]);
  useEffect(()=>{const current=detailRef.current;if(current&&!editing&&detailOwner.current===ownerId){const updated=articles.find(item=>item.id===current.id);if(updated&&updated.revision>current.revision){detailRef.current=updated;setDetail(updated);}else if(updated&&updated.revision===current.revision&&Array.isArray(updated.collectionOrigins)&&JSON.stringify(updated.collectionOrigins)!==JSON.stringify(current.collectionOrigins)){const next={...current,collectionOrigins:updated.collectionOrigins};detailRef.current=next;setDetail(next);}}},[articles,editing,ownerId]);
  const topicOptions=[...new Set(articles.flatMap(a=>articleReadingTopics(a).length?articleReadingTopics(a):['未分类']))].sort();
  const sourceOptions=[...new Set(articles.flatMap(a=>articleSourceLabels(a,sources).length?articleSourceLabels(a,sources):['手工素材']))].sort();
  const filtered=useMemo(()=>articles.filter(a=>{
    const d=a.data;
    if(view==='rss'&&!articleHasSourceType(a,'rss'))return false;
    if(view==='reader'&&!articleHasSourceType(a,'reader'))return false;
    if(view==='starred'&&!d.starred)return false;
    if(view==='later'&&!d.later)return false;
    if(view==='unread'&&d.read)return false;
    if(topic!=='all'&&!(articleReadingTopics(a).length?articleReadingTopics(a):['未分类']).includes(topic))return false;
    if(source.startsWith('rss:')&&!articleSourceIds(a).includes(source.slice(4)))return false;
    if(source.startsWith('label:')&&!(articleSourceLabels(a,sources).length?articleSourceLabels(a,sources):['手工素材']).includes(source.slice(6)))return false;
    const haystack=[d.title,d.summary,articleBody(a),sourceName(a,sources),articleTopic(a)].map(text).join('\n').toLowerCase();
    return haystack.includes(query.trim().toLowerCase());
  }).sort((a,b)=>text(b.data.publishedAt || b.data.collectedAt || b.createdAt).localeCompare(text(a.data.publishedAt || a.data.collectedAt || a.createdAt))),[articles,view,topic,source,query,sources]);
  useEffect(()=>setArticlePage(1),[query,view,topic,source]);
  async function changeFlag(a:WBRecord,key:'starred'|'later'|'read') {
    if(busy||!ownerId)return;const owner=ownerId,generation=detailGeneration.current;setBusy(true);
    try {const updated=await save('articles',{[key]:!a.data[key]},a,undefined,owner);if(activeOwner.current!==owner)return;if(detailGeneration.current===generation&&detailRef.current?.id===a.id){const next={...updated,collectionOrigins:a.collectionOrigins};detailRef.current=next;setDetail(next);}await refresh();}
    catch(error){if(activeOwner.current===owner)notify((error as Error).message);}finally{setBusy(false);}
  }
  async function openArticle(a:WBRecord) {
    showDetail(a);const generation=detailGeneration.current,owner=ownerId;
    const pendingKey=owner+':'+a.id;if(!a.data.read&&owner&&!pendingReads.current.has(pendingKey)){pendingReads.current.add(pendingKey);setReadPending([...pendingReads.current]);try{const updated=await save('articles',{read:true},a,undefined,owner);if(activeOwner.current!==owner)return;if(detailGeneration.current===generation&&detailRef.current?.id===a.id){const next={...updated,collectionOrigins:a.collectionOrigins};detailRef.current=next;setDetail(next);}await refresh();}catch(error){if(activeOwner.current===owner&&detailGeneration.current===generation)notify((error as Error).message);}finally{pendingReads.current.delete(pendingKey);setReadPending([...pendingReads.current]);}}
  }
  async function addTopic(a:WBRecord) {
    if(busy||!ownerId)return;const owner=ownerId;setBusy(true);
    try{
      const {item,reused}=await api('article-topic',{method:'POST',headers:{'X-Workbench-Expected-Owner':owner},body:JSON.stringify({articleId:a.id,revision:a.revision})});
      if(activeOwner.current!==owner)return;
      try{await (refreshStrict||refresh)();}catch{if(activeOwner.current===owner)notify('选题已建立或找到，但列表刷新失败；请刷新后查看。');return;}
      if(activeOwner.current!==owner)return;const snapshot=item.data?.sourceSnapshot,limited=!reused&&(snapshot?.truncatedFields?.length||snapshot?.unsupportedFields?.length);notify(reused?'已找到关联选题':limited?'已加入选题中心；来源摘录有截断或不支持的字段，请查看原素材。':'已加入选题中心');navigate('topics',item.id);
    }catch(error){if(activeOwner.current===owner)notify((error as Error).message+' 如请求结果不明，请刷新后重新选择素材；再次执行会核对已有选题。');}finally{setBusy(false);}
  }
  async function submitArticle(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();const form=e.currentTarget;const f=new FormData(form);setBusy(true);
    try{
      const url=text(f.get('url')).trim();if(url&&!safeUrl(url))throw new Error('原文链接需要 http/https 地址');
      await save('articles',{title:text(f.get('title')).trim(),url,source:text(f.get('source')).trim() || '手工素材',readingTopic:text(f.get('readingTopic')).trim() || '未分类',
        summary:text(f.get('summary')).trim(),content:text(f.get('content')).trim(),publishedAt:text(f.get('publishedAt')) || null,collectedAt:new Date().toISOString(),sourceType:'manual',origin:'owner',read:false,starred:false,later:false});
      await refresh();setManual(false);notify('素材已保存');
    }catch(error){notify((error as Error).message);}finally{setBusy(false);}
  }
  async function submitSource(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();const form=e.currentTarget;const f=new FormData(form);setBusy(true);
    try{
      const url=safeUrl(f.get('url'));if(!url)throw new Error('RSS 地址需要使用 http/https');
      if(!scanComplete(coverage,'sources'))throw new Error('订阅源尚未完整载入或已变化，请继续加载或刷新后再检查重复地址。');
      if(sources.some(s=>safeUrl(s.data.url)===url))throw new Error('该 RSS 地址已存在');
      const intervalMinutes=Number(f.get('intervalMinutes')||60);if(!Number.isInteger(intervalMinutes)||intervalMinutes<5)throw new Error('同步间隔至少 5 分钟，并使用整数。');
      await save('sources',{name:text(f.get('name')).trim(),url,readingTopic:text(f.get('readingTopic')).trim(),intervalMinutes,enabled:true,type:'rss',status:'pending',lastSyncedAt:null,lastError:null},undefined,undefined,ownerId);
      await refresh();notify('订阅已添加，可以立即同步');
      form.reset();
    }catch(error){notify((error as Error).message);}finally{setBusy(false);}
  }
  async function updateSource(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();if(!editingSource||!ownerId)return;const original=editingSource,owner=ownerId,form=new FormData(e.currentTarget),name=text(form.get('name')).trim(),url=safeUrl(form.get('url')),readingTopic=text(form.get('readingTopic')).trim(),intervalMinutes=Number(form.get('intervalMinutes')||60);setBusy(true);
    try{if(!name)throw new Error('请填写订阅名称。');if(!url)throw new Error('RSS 地址需要使用 http/https');if(!Number.isInteger(intervalMinutes)||intervalMinutes<5)throw new Error('同步间隔至少 5 分钟，并使用整数。');if(!scanComplete(coverage,'sources'))throw new Error('订阅源尚未完整载入或已变化，请继续加载或刷新后再检查重复地址。');if(sources.some(source=>source.id!==original.id&&safeUrl(source.data.url)===url))throw new Error('该 RSS 地址已存在');await save('sources',{name,url,readingTopic,topic:readingTopic,intervalMinutes},original,undefined,owner);if(activeOwner.current!==owner)return;setEditingSource(null);setSourceTests(old=>{const next={...old};delete next[original.id];return next;});try{await (refreshStrict||refresh)();notify('订阅已更新；已有素材和原有来源记录保持不变。');}catch{notify('订阅已保存，但列表刷新失败；请手动刷新后核对。');}}catch(error){if(activeOwner.current===owner)notify((error as Error).message);}finally{setBusy(false);}
  }
  async function testSource(source:WBRecord){
    if(!ownerId)return;const owner=ownerId;setBusy(true);try{const result=await api('test',{method:'POST',headers:{'X-Workbench-Expected-Owner':owner},body:JSON.stringify({kind:'sources',id:source.id})});if(activeOwner.current!==owner)return;const message=text(result.message)||'服务未返回实际核验结果，尚不能确认连接成功。';setSourceTests(old=>({...old,[source.id]:{ok:!!result.message,message}}));notify(message);}catch(error){if(activeOwner.current===owner){const message=(error as Error).message;setSourceTests(old=>({...old,[source.id]:{ok:false,message}}));notify(message);}}finally{setBusy(false);}
  }
  async function syncSource(s:WBRecord){
    setBusy(true);let message='';
    try{
      try{const body=await api('rss',{method:'POST',body:JSON.stringify({sourceId:s.id})});message=body.message || `同步完成${typeof body.created==='number'?'，新增 '+body.created+' 条':''}`;}
      catch(error){message=(error as Error).message;}
      try{await (refreshStrict||refresh)();}catch{message+='；订阅列表刷新失败，请手动刷新数据后核对状态。';}
      notify(message);
    }finally{setBusy(false);}
  }
  async function toggleSource(s:WBRecord){setBusy(true);try{await save('sources',{enabled:s.data.enabled===false},s);await refresh();}catch(error){notify((error as Error).message);}finally{setBusy(false);}}
  async function deleteSource(s:WBRecord){if(!window.confirm('移除这个订阅源？已收录的文章会保留。'))return;setBusy(true);try{await remove('sources',s);await refresh();notify('订阅已移除，历史文章仍保留');}catch(error){notify((error as Error).message);}finally{setBusy(false);}}
  const controls=(a:WBRecord)=>{
    const linked=topics.find(t=>Array.isArray(t.data.articleIds)&&t.data.articleIds.includes(a.id));
    const flagDisabled=busy||readPending.includes(ownerId+':'+a.id)||!ownerId;return <div className="wb-actions"><button className="wb-button" disabled={flagDisabled} aria-pressed={!!a.data.starred} aria-label={(a.data.starred?'取消收藏：':'收藏：')+a.data.title} onClick={()=>changeFlag(a,'starred')}><Star weight={a.data.starred?'fill':'regular'} size={18}/>{a.data.starred?'已收藏':'收藏'}</button><button className="wb-button" disabled={flagDisabled} aria-pressed={!!a.data.later} onClick={()=>changeFlag(a,'later')}><Clock size={18}/>{a.data.later?'已存稍后读':'稍后读'}</button><button className="wb-button" disabled={flagDisabled} aria-pressed={!!a.data.read} onClick={()=>changeFlag(a,'read')}><Check size={18}/>{a.data.read?'已读':'标记已读'}</button><button className="primary" disabled={flagDisabled} onClick={()=>addTopic(a)}>{linked?'查看关联选题':'加入选题'}<Plus size={17}/></button></div>;
  };
  return <div className="wb-stack"><WebSearch store={store} refresh={refresh} notify={notify} navigate={navigate}/>
    <div className="wb-toolbar"><div className="wb-tabs" aria-label="阅读视图">{[['all','全部资讯'],['reader','精选日报'],['rss','我的订阅'],['starred','收藏'],['later','稍后读'],['unread','未读']].map(([value,label])=><button className={'wb-button '+(view===value?'selected':'')} aria-pressed={view===value} key={value} onClick={()=>setView(value)}>{label}</button>)}</div><button className="wb-button" onClick={()=>setSourceModal(true)}><Rss size={18}/>管理 RSS</button><button className="primary" onClick={()=>setManual(true)}><Plus size={18}/>添加素材</button></div>
    <Panel title="集中阅读" action={<span className="wb-muted">{filtered.length} 条结果 / {articles.length} 条已载入素材</span>}><div className="wb-toolbar"><Field label="全文检索"><input aria-label="阅读关键词" type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="搜索标题、正文、摘要与来源"/></Field><Field label="阅读主题"><select value={topic} onChange={e=>setTopic(e.target.value)}><option value="all">全部主题</option>{topicOptions.map(t=><option key={t}>{t}</option>)}</select></Field><Field label="资讯来源"><select value={source} onChange={e=>setSource(e.target.value)}><option value="all">全部来源</option>{sources.length>0&&<optgroup label="具体 RSS 订阅">{sources.map(s=><option key={s.id} value={'rss:'+s.id}>{text(s.data.name)||'未命名订阅'}</option>)}</optgroup>}<optgroup label="媒体与来源名称">{sourceOptions.map(s=><option key={s} value={'label:'+s}>{s}</option>)}</optgroup></select></Field><button className="wb-button" onClick={()=>{setQuery('');setTopic('all');setSource('all');setView('all');}}><FunnelSimple size={18}/>重置筛选</button></div>
      {filtered.length?<div className="wb-article-grid">{filtered.slice((articlePage-1)*24,articlePage*24).map(a=><article className="wb-reading-card" key={a.id}><div className="wb-actions"><Tag>{articleTopic(a)}</Tag><span className="wb-muted">{sourceName(a,sources)}</span>{articleHasSourceType(a,'rss')&&<Tag>RSS</Tag>}</div><button className="wb-article-title" onClick={()=>openArticle(a)}><h3>{a.data.title}</h3></button><p className="wb-muted">{text(a.data.summary || articleBody(a)).slice(0,230) || '打开查看素材详情'}</p><p className="wb-muted">发布：{displayTime(a.data.publishedAt)} · 收录：{displayTime(a.data.collectedAt || a.createdAt)}</p>{controls(a)}</article>)}</div>:<Empty title={articles.length?'没有匹配的资讯':'开始建立你的阅读中心'}>{articles.length?'调整关键词或筛选条件后再试。':'添加 RSS 订阅、导入 Reader 日报，或者手工保存第一条素材。'}</Empty>}
    <div className="wb-actions wb-pagination"><button className="wb-button" disabled={articlePage<=1} onClick={()=>setArticlePage(p=>p-1)}>上一页</button><span className="wb-muted">已载入范围第 {articlePage} / {Math.max(1,Math.ceil(filtered.length/24))} 页</span><button className="wb-button" disabled={articlePage*24>=filtered.length} onClick={()=>setArticlePage(p=>p+1)}>下一页</button>{coverage?.articles?.hasMore&&!coverage.articles.changed&&<button className="wb-button" disabled={busy} onClick={()=>void loadMore?.('articles')}>继续载入更多素材</button>}</div></Panel>
    {detail&&detailOwner.current===ownerId&&<Modal title="阅读素材" onClose={()=>showDetail(null)}><div className="wb-stack"><h2>{detail.data.title}</h2><p className="wb-muted">{sourceName(detail,sources)} · {articleTopic(detail)} · {displayTime(detail.data.publishedAt)}</p>{safeUrl(detail.data.url)&&<a className="wb-button" href={safeUrl(detail.data.url)!} target="_blank" rel="noreferrer">打开原文<ArrowSquareOut size={18}/></a>}<div className="wb-pre wb-article-body">{articleBody(detail) || '这条记录未收录全文，请通过原文链接阅读。'}</div>{controls(detail)}<button type="button" className="wb-button" disabled={busy||readPending.includes(ownerId+':'+detail.id)||!ownerId} onClick={()=>setEditing(detail)}>编辑素材</button>{readPending.includes(ownerId+':'+detail.id)&&<p className="wb-muted" role="status">正在更新阅读状态，完成后可编辑素材。</p>}</div></Modal>}
    {editing&&detailOwner.current===ownerId&&<ArticleEditor key={ownerId+':'+editing.id+':'+editing.revision} item={editing} ownerId={ownerId} refresh={refreshStrict||refresh} notify={notify} registerLeaveGuard={registerLeaveGuard} onClose={()=>setEditing(null)} onSaved={item=>{setEditing(null);if(detailRef.current?.id===item.id){detailRef.current=item;setDetail(item);}}}/>}
    {manual&&<Modal title="添加阅读素材" onClose={()=>setManual(false)}><form className="wb-form" onSubmit={submitArticle}><Field label="标题"><input name="title" required maxLength={1000}/></Field><div className="wb-form-grid"><Field label="原文链接（可选）"><input name="url" type="url" placeholder="https://"/></Field><Field label="来源"><input name="source" placeholder="媒体、作者或自己的素材"/></Field><Field label="阅读主题"><input name="readingTopic" placeholder="例如：AI 工具" list="reading-topic-options"/><datalist id="reading-topic-options">{topicOptions.map(t=><option key={t} value={t}/>)}</datalist></Field><Field label="原文发布时间（可选）"><input name="publishedAt" type="datetime-local"/></Field></div><Field label="摘要"><textarea name="summary" rows={3}/></Field><Field label="正文或素材笔记"><textarea name="content" rows={10}/></Field><p className="wb-muted">手工添加会保存为独立素材，可为同一链接记录不同角度；RSS、搜索和 Agent 收录按原文链接去重。</p><button className="primary" disabled={busy}>{busy?'保存中…':'保存素材'}</button></form></Modal>}
    {editingSource&&<Modal title="编辑 RSS 订阅" onClose={()=>{if(!busy)setEditingSource(null);}} lockClose={busy}><form className="wb-form" onSubmit={updateSource}><p className="wb-muted">主题仅影响以后收录的素材，已有来源记录保持不变。保存时会检查订阅的原始修订。</p><div className="wb-form-grid"><Field label="订阅名称"><input name="name" required maxLength={300} defaultValue={text(editingSource.data.name)}/></Field><Field label="RSS / Atom 地址"><input name="url" type="url" required defaultValue={text(editingSource.data.url)}/></Field><Field label="默认阅读主题"><input name="readingTopic" defaultValue={text(editingSource.data.readingTopic||editingSource.data.topic)}/></Field><Field label="同步间隔（分钟）"><input name="intervalMinutes" type="number" min="5" step="1" defaultValue={editingSource.data.intervalMinutes||60}/></Field></div><button className="primary" disabled={busy}>{busy?'保存中…':'保存订阅'}</button></form></Modal>}
    {sourceModal&&<Modal title="RSS 订阅管理" onClose={()=>setSourceModal(false)} lockClose={opmlBusy}><div className="wb-stack"><form className="wb-form" onSubmit={submitSource}><div className="wb-form-grid"><Field label="订阅名称"><input name="name" required maxLength={300} placeholder="来源名称"/></Field><Field label="RSS / Atom 地址"><input name="url" type="url" required placeholder="https://example.com/feed.xml"/></Field><Field label="默认阅读主题"><input name="readingTopic" placeholder="例如：AI 行业"/></Field><Field label="同步间隔（分钟）"><input name="intervalMinutes" type="number" min="5" step="1" defaultValue="60"/></Field></div><button className="primary" disabled={busy||opmlBusy}>添加订阅</button></form><OpmlSubscriptions disabled={busy} sources={sources} ownerId={ownerId} coverage={coverage} refresh={refresh} refreshStrict={refreshStrict} notify={notify} onBusyChange={setOpmlBusy}/><p className="wb-muted">RSS 和 Agent 资讯进入同一个素材库。暂停采集或移除订阅源都会保留已收录文章。</p><p className="wb-muted">这里可添加、编辑、测试连接、同步和导入导出订阅。主题变更只影响之后收录的素材。</p>{sources.length?sources.map(s=><article className="wb-list-row" key={s.id} style={selection===s.id?{outline:'1px solid var(--accent)'}:undefined}><div><h3>{s.data.name}</h3><a href={safeUrl(s.data.url)||undefined} target="_blank" rel="noreferrer">{s.data.url}</a><p className="wb-muted">{s.data.enabled===false?'已暂停':s.data.lastError?'同步受阻':s.data.lastSyncedAt?'已同步':'等待首次同步'} · 最近同步 {displayTime(s.data.lastSyncedAt || s.data.lastFetchedAt)}</p>{s.data.lastError&&<p role="status">{text(s.data.lastError)}</p>}{sourceTests[s.id]&&<p role="status" className={sourceTests[s.id].ok?'wb-muted':'wb-alert'}>{sourceTests[s.id].message}</p>}</div><div className="wb-actions"><button type="button" className="wb-button" disabled={busy||opmlBusy} onClick={()=>setEditingSource(s)}>编辑</button><button type="button" className="wb-button" disabled={busy||opmlBusy} onClick={()=>testSource(s)}>测试连接</button><button className="wb-button" disabled={busy||opmlBusy||s.data.enabled===false} onClick={()=>syncSource(s)}>立即同步</button><button className="wb-button" disabled={busy||opmlBusy} onClick={()=>toggleSource(s)}>{s.data.enabled===false?'恢复采集':'暂停采集'}</button><button className="wb-button danger" disabled={busy||opmlBusy} onClick={()=>deleteSource(s)}>移除</button></div></article>):<Empty title="还没有自定义订阅">添加你的 RSS / Atom 地址，开始收录内容。</Empty>}</div></Modal>}
  </div>;
}

function TopicBriefEditor({data}:{data:Record<string,unknown>}){
  const values=topicBriefValues(data),structured=topicBriefFields.some(({key})=>data[key]!==undefined&&data[key]!==null&&typeof data[key]!=='string');
  return <fieldset className="wb-form"><legend>制作要求与判断依据</legend><p className="wb-muted">这些信息可留空。推荐理由、你的观点与原始来源分别保存；缺失材料不视为已经取得。</p>{topicBriefFields.map(({key,label,maximum})=><Field key={key} label={label}>{key==='contentFormat'?<><input name={key} maxLength={maximum} list="wb-topic-formats" defaultValue={values[key]} placeholder="例如：公众号图文、X串帖、实测视频脚本"/><datalist id="wb-topic-formats">{['公众号图文','X普通帖','X串帖','X长文章','博客长文','图文笔记','短视频脚本','教程／实测'].map(value=><option key={value} value={value}/>)}</datalist></>:<textarea name={key} rows={key==='timeliness'?2:3} maxLength={maximum} defaultValue={values[key]} placeholder={key==='recommendationReason'?'为何值得制作？这是推荐判断，仍需核对来源。':key==='timeliness'?'例如：长期有效；或只适用于某个事件、时间窗口。':key==='missingMaterials'?'列出尚需补充的原图、真实案例、数据或待核实事实。':'你希望表达的观点、真实经历与表达要求。'}/>}{key==='timeliness'&&<small>记录内容时效，不会自动创建截止日期或发布排期。</small>}{key==='recommendationReason'&&<small>保留Agent推荐或人工判断，不将其标为已核实事实。</small>}</Field>)}{structured&&<p className="wb-muted">旧记录的数组／结构化值以文字预览；未修改会保留原结构，修改后保存为本次文字，旧值保留在修订历史。</p>}</fieldset>;
}
function TopicBriefPreview({data}:{data:Record<string,unknown>}){
  const values=topicBriefValues(data);
  return <details><summary className="wb-muted">形式、时效与制作依据</summary><div className="wb-stack">{topicBriefFields.map(({key,label})=><div key={key}><strong>{label}</strong><p className="wb-pre">{values[key]||'尚未填写'}</p></div>)}<p className="wb-muted">推荐理由与用户观点属于判断；引用事实仍需按来源核对。缺失材料不会自动补齐。</p></div></details>;
}

export function TopicsPage({store,refresh,notify,navigate,selection,coverage,loadMore,ownerId}:PageProps){
  const topics=store.topics || [],articles=store.articles || [],accounts=store.accounts || [],projects=store.projects || [];
  const currentOwner=useRef(ownerId);currentOwner.current=ownerId;
  const [query,setQuery]=useState(''),[filter,setFilter]=useState('all'),[edit,setEdit]=useState<WBRecord|null|undefined>(),[busy,setBusy]=useState(false);
  const [accountIds,setAccounts]=useState<string[]>([]),[articleIds,setArticles]=useState<string[]>([]);
  const [materialQuery,setMaterialQuery]=useState(''),[materialView,setMaterialView]=useState<'all'|'selected'>('all'),[materialPage,setMaterialPage]=useState(0);
  function open(item:WBRecord|null){setEdit(item);setAccounts(Array.isArray(item?.data.accountIds)?item!.data.accountIds:[]);setArticles(Array.isArray(item?.data.articleIds)?item!.data.articleIds:[]);setMaterialQuery('');setMaterialView('all');setMaterialPage(0);}
  useEffect(()=>{if(selection){const t=topics.find(item=>item.id===selection);if(t)open(t);}},[selection]);
  const filtered=topics.filter(t=>(filter==='all'?t.data.status!=='archived':t.data.status===filter)&&[t.data.title,t.data.angle,t.data.audience,t.data.source,t.data.track,...Object.values(topicBriefValues(t.data))].map(text).join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const toggle=(values:string[],id:string)=>values.includes(id)?values.filter(v=>v!==id):[...values,id];
  const selectedMaterials=useMemo(()=>new Set(articleIds),[articleIds]),loadedMaterialIds=useMemo(()=>new Set(articles.map(article=>article.id)),[articles]);
  const missingMaterialIds=[...selectedMaterials].filter(id=>!loadedMaterialIds.has(id));
  const matchingMaterials=useMemo(()=>{const needle=materialQuery.trim().toLowerCase();return articles.filter(article=>(materialView!=='selected'||selectedMaterials.has(article.id))&&[article.data.title,article.data.source,article.data.summary].map(text).join('\n').toLowerCase().includes(needle));},[articles,materialQuery,materialView,selectedMaterials]);
  const materialPageCount=Math.max(1,Math.ceil(matchingMaterials.length/75)),currentMaterialPage=Math.min(materialPage,materialPageCount-1),shownMaterials=matchingMaterials.slice(currentMaterialPage*75,(currentMaterialPage+1)*75);
  useEffect(()=>setMaterialPage(previous=>Math.min(previous,materialPageCount-1)),[materialPageCount]);
  async function submit(e:React.FormEvent<HTMLFormElement>){
    e.preventDefault();const f=new FormData(e.currentTarget);setBusy(true);
    try{const brief=topicBriefPatch(Object.fromEntries(topicBriefFields.map(({key})=>[key,text(f.get(key))])) as TopicBriefValues,edit?.data);
      const item=await save('topics',{title:text(f.get('title')).trim(),angle:text(f.get('angle')).trim(),audience:text(f.get('audience')).trim(),priority:f.get('priority'),status:f.get('status'),source:text(f.get('source')).trim(),accountIds,articleIds,...brief,
      ...(!edit?{origin:'manual'}:{})},edit || undefined);await refresh();setEdit(undefined);notify(edit?'选题已更新':'选题已创建');return item;}
    catch(error){notify((error as Error).message);}finally{setBusy(false);}
  }
  async function archive(t:WBRecord){setBusy(true);try{await save('topics',{status:t.data.status==='archived'?'pending':'archived'},t);await refresh();notify(t.data.status==='archived'?'已恢复到待筛选':'已移入暂存');}catch(error){notify((error as Error).message);}finally{setBusy(false);}}
  async function create(t:WBRecord){
    if(!ownerId){notify('当前所有者身份尚未确认，请刷新后重试。');return;}
    setBusy(true);try{
      const {item:project,reused,topicStatus}=await api('topic-project',{method:'POST',headers:{'X-Workbench-Expected-Owner':ownerId},body:JSON.stringify({topicId:t.id,revision:t.revision,markCreating:true})});
      if(!project||typeof project.id!=='string'||typeof reused!=='boolean'||!['updated','reused','preserved','not_updated'].includes(topicStatus))throw new Error('服务器没有返回可确认的创作项目，请刷新后核对。');
      if(currentOwner.current!==ownerId)return;
      if(topicStatus==='not_updated')notify('创作项目已建立；选题状态未能同步，刷新后可查看关联项目。');
      if(currentOwner.current!==ownerId)return;
      try{await refresh();}catch{if(currentOwner.current===ownerId)notify('创作项目已建立或找到，但列表刷新失败；请刷新后核对并继续。');return;}
      if(currentOwner.current!==ownerId)return;setEdit(undefined);navigate('create',project.id);
    }catch(error){if(currentOwner.current===ownerId)notify((error as Error).message);}finally{setBusy(false);}
  }
  const materialPicker=<fieldset><legend>关联阅读素材</legend><div className="wb-form-grid"><Field label="筛选关联素材"><input type="search" value={materialQuery} onChange={event=>{setMaterialQuery(event.target.value);setMaterialPage(0);}} placeholder="按标题、来源或摘要查找"/></Field><Field label="素材视图"><select value={materialView} onChange={event=>{setMaterialView(event.target.value as 'all'|'selected');setMaterialPage(0);}}><option value="all">全部已载入素材</option><option value="selected">只看已选素材</option></select></Field></div><p className="wb-muted" aria-live="polite">已选 {selectedMaterials.size} 条 · 当前筛选 {matchingMaterials.length} 条已载入素材{missingMaterialIds.length?' · '+missingMaterialIds.length+' 条已选引用未载入':''}。切换筛选或分页保留选择，每页最多75条。</p>{shownMaterials.length?<div style={{maxHeight:360,overflowY:'auto',margin:'12px 0'}}>{shownMaterials.map(article=><label className="wb-check" key={article.id} style={{alignItems:'flex-start',padding:'9px 0',borderBottom:'1px solid var(--line)'}}><input type="checkbox" disabled={busy} checked={selectedMaterials.has(article.id)} onChange={()=>setArticles(previous=>toggle(previous,article.id))} style={{marginTop:4}}/><span style={{minWidth:0,overflowWrap:'anywhere'}}><strong style={{display:'block'}}>{text(article.data.title)||'未命名素材'}</strong><small className="wb-muted" style={{display:'block'}}>{text(article.data.source)||'来源未填写'}</small>{article.data.summary&&<small className="wb-muted" style={{display:'block'}}>{text(article.data.summary).slice(0,110)}</small>}</span></label>)}</div>:<p className="wb-muted">{articles.length?'没有匹配的已载入素材，可调整关键词或素材视图。':'尚未载入阅读素材。'}已有选择不会因此移除。</p>}<div className="wb-actions">{coverage?.articles?.hasMore&&!coverage.articles.changed&&<button type="button" className="wb-button" disabled={busy} onClick={()=>void loadMore?.('articles')}>继续载入更多素材</button>}<button type="button" className="wb-button" disabled={busy||currentMaterialPage===0} onClick={()=>setMaterialPage(currentMaterialPage-1)}>上一页素材</button><span className="wb-muted">第 {currentMaterialPage+1} / {materialPageCount} 页{shownMaterials.length?' · '+(currentMaterialPage*75+1)+'—'+(currentMaterialPage*75+shownMaterials.length):''}</span><button type="button" className="wb-button" disabled={busy||currentMaterialPage+1>=materialPageCount} onClick={()=>setMaterialPage(currentMaterialPage+1)}>下一页素材</button></div>{missingMaterialIds.length>0&&<details open={materialView==='selected'}><summary className="wb-muted">{missingMaterialIds.length} 条未载入的已选引用（保持关联）</summary><p className="wb-muted">这些ID尚未载入，可能超出当前范围或已归档。保存时保留，只有明确移除才解除关联。</p>{missingMaterialIds.map(id=><div className="wb-actions" key={id} style={{margin:'10px 0'}}><code style={{minWidth:0,overflowWrap:'anywhere'}}>{id}</code><button type="button" className="wb-text-button danger" disabled={busy} aria-label={'移除未载入关联 '+id} onClick={()=>setArticles(previous=>previous.filter(value=>value!==id))}>移除此关联</button></div>)}</details>}</fieldset>;
  return <div className="wb-stack"><div className="wb-toolbar"><Field label="搜索选题"><input type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="标题、角度、受众、来源"/></Field><Field label="选题状态"><select value={filter} onChange={e=>setFilter(e.target.value)}><option value="all">全部活跃选题</option>{Object.entries(statuses).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></Field><button className="primary" onClick={()=>open(null)}><Plus size={18}/>新建选题</button></div>
    <Panel title="从素材到创作" action={<span className="wb-muted">{filtered.length} 个已载入范围内的选题</span>}>{filtered.length?filtered.map(t=>{
      const existing=projects.find(p=>p.data.topicId===t.id),linked=articles.filter(a=>(t.data.articleIds || []).includes(a.id));
      return <article className="wb-list-row wb-topic-row" key={t.id}><div style={{flex:1,minWidth:0}}><div className="wb-actions"><Tag>{statuses[t.data.status] || '待筛选'}</Tag><Tag tone={t.data.priority==='high'?'warm':''}>{priorities[t.data.priority] || '普通优先级'}</Tag>{t.data.origin&&<span className="wb-muted">{({reading:'阅读素材',manual:'手工选题','legacy-studio':'历史工作台',analysis:'数据复盘',agent:'Agent 推荐'} as Record<string,string>)[t.data.origin] || t.data.origin}</span>}</div><button className="wb-article-title" onClick={()=>open(t)}><h3>{t.data.title}</h3></button><p>{t.data.angle || t.data.note || '尚未确定切入角度，可以与 AI 讨论后完善。'}</p><p className="wb-muted">受众：{t.data.audience || '待确定'} · 已载入 {linked.length} / {Array.isArray(t.data.articleIds)?t.data.articleIds.length:0} 条关联素材 · {(t.data.accountIds || []).map((id:string)=>accounts.find(a=>a.id===id)?.data.name).filter(Boolean).join('、') || '未指定账号'}</p><TopicBriefPreview data={t.data}/>{t.data.requiresMaterials&&<Tag>待补充真实案例</Tag>}{t.data.evidenceGrade&&<span className="wb-muted">历史依据等级 {t.data.evidenceGrade} · {t.data.evidenceNote}</span>}{t.data.sourceDate&&<p className="wb-muted">来源日期 {t.data.sourceDate}</p>}</div><div className="wb-actions"><button className="wb-button" onClick={()=>open(t)}>编辑详情</button><button className="primary" disabled={busy} onClick={()=>create(t)}>{existing?'继续创作':'开始创作'}</button><button className="wb-button" disabled={busy} onClick={()=>archive(t)}>{t.data.status==='archived'?'恢复':'暂存'}</button></div></article>;
    }):<Empty title={topics.length?'没有匹配的选题':'还没有创作选题'}>在阅读中心把素材加入选题，或直接创建自己的角度。</Empty>}{coverage?.topics?.hasMore&&!coverage.topics.changed&&<button className="wb-button" disabled={busy} onClick={()=>void loadMore?.('topics')}>继续载入更多选题</button>}</Panel>
    {edit!==undefined&&<Modal title={edit?'编辑选题':'新建选题'} onClose={()=>setEdit(undefined)}><form className="wb-form" onSubmit={submit}>{edit&&<AnalysisEvidence data={edit.data} navigate={navigate}/>}<Field label="选题标题"><input name="title" required maxLength={1000} defaultValue={edit?.data.title || ''}/></Field><Field label="切入角度／要回答的问题"><textarea name="angle" rows={4} defaultValue={edit?.data.angle || edit?.data.note || ''}/></Field><div className="wb-form-grid"><Field label="目标受众"><input name="audience" defaultValue={edit?.data.audience || ''} placeholder="这篇内容写给谁？"/></Field><Field label="优先级"><select name="priority" defaultValue={edit?.data.priority || 'normal'}>{Object.entries(priorities).map(([v,label])=><option value={v} key={v}>{label}</option>)}</select></Field><Field label="状态"><select name="status" defaultValue={edit?.data.status || 'pending'}>{Object.entries(statuses).map(([v,label])=><option key={v} value={v}>{label}</option>)}</select></Field></div><TopicBriefEditor data={edit?.data||{}}/><Field label="原始来源链接与历史材料"><textarea name="source" rows={4} defaultValue={edit?.data.source || ''}/></Field><fieldset><legend>目标账号</legend>{accounts.length?accounts.map(a=><label className="wb-check" key={a.id}><input type="checkbox" checked={accountIds.includes(a.id)} onChange={()=>setAccounts(toggle(accountIds,a.id))}/>{a.data.name} · {a.data.platformLabel || a.data.platform}</label>):<p className="wb-muted">可先保存选题，再到设置添加账号。</p>}</fieldset>{materialPicker}<p className="wb-muted">开始创作时保存当前形式、推荐依据、观点、时效及缺失材料，并保留来源与素材修订。旧来源字段按原记录保留；后续观点可单独填写。已有项目不会被选题修改自动覆盖。</p><div className="wb-actions"><button className="primary" disabled={busy}>{busy?'保存中…':'保存选题'}</button>{edit&&<button type="button" className="wb-button" disabled={busy} onClick={()=>{setEdit(undefined);create(edit);}}>按已保存版本{projects.some(p=>p.data.topicId===edit.id)?'继续创作':'开始创作'}</button>}</div></form></Modal>}
  </div>;
}
