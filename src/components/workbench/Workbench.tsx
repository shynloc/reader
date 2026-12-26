'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import dynamic from 'next/dynamic';
import {House,BookOpen,Lightbulb,PencilLine,PaperPlaneTilt,ChartBar,GearSix,Moon,Sun,SlidersHorizontal,ArrowRight,Pause,Play,Shuffle,MagnifyingGlass,SignOut} from '@phosphor-icons/react';
import {api,kinds,type WBRecord,type PageProps} from './api';
import {Panel,Empty,Tag} from './UI';
import {ReadingPage,TopicsPage} from './ReadingTopics';
import {CreationPage} from './Creation';
import {Dashboard} from './Dashboard';
import {Login} from './Login';
import {WorkbenchSearch} from './WorkbenchSearch';
import {useRecordSelection,resolveRecordSelection} from './useRecordSelection';
import {recordDestination} from '@/lib/workbench/navigation';
import {scanRecordBatch,scanCoverage,sameScanVersion,type ScanCoverage,type ScanVersion} from '@/lib/workbench/record-scan';
import {createLeaveGuardCoordinator,type LeaveGuard} from '@/lib/workbench/leave-guard';
import {createGuardedHistory,type HistoryPosition} from '@/lib/workbench/history-route';
import {PublishPage,AnalyticsPage,SettingsPage} from './Operations';
import './visuals/reader.css';
import './visuals/fidelity.css';
import './visuals/ember.css';
import './workbench.css';
import useButtonFeedback from './visuals/useButtonFeedback';
const Aurora=dynamic(()=>import('./visuals/Aurora'),{ssr:false});
const navigation=[['dashboard','工作总览',House],['read','阅读中心',BookOpen],['topics','选题中心',Lightbulb],['create','创作中心',PencilLine],['publish','发布管理',PaperPlaneTilt],['analytics','数据中心',ChartBar],['settings','设置',GearSix]] as const;
const historyIndexKey='readerWorkbenchIndex';
const historyObject=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?{...value as Record<string,unknown>}:{};
const historyIndex=(state:Record<string,unknown>)=>Number.isSafeInteger(state[historyIndexKey])&&Number(state[historyIndexKey])>=0?Number(state[historyIndexKey]):null;
export function Workbench(){
 const [auth,setAuth]=useState<any>(null),[error,setError]=useState(''),[store,setStore]=useState<Record<string,WBRecord[]>>({}),[counts,setCounts]=useState<Record<string,number>>({}),[health,setHealth]=useState<any>(null);
 const [coverage,setCoverage]=useState<Record<string,ScanCoverage>>({});
 const scanRef=useRef<{rows:Record<string,WBRecord[]>;versions:Record<string,ScanVersion>;coverage:Record<string,ScanCoverage>}>({rows:{},versions:{},coverage:{}}),scanGeneration=useRef(0),scanLimits=useRef<Record<string,number>>({});
 const [page,setPage]=useState('dashboard'),[selection,setSelection]=useState<string>(),[theme,setTheme]=useState('holo'),[elegant,setElegant]=useState('light'),[loading,setLoading]=useState(false),[notice,setNotice]=useState(''),[search,setSearch]=useState('');
 const [controls,setControls]=useState(false),[speed,setSpeed]=useState(1),[intensity,setIntensity]=useState(1.65),[density,setDensity]=useState(1),[paused,setPaused]=useState(false),[generation,setGeneration]=useState(0),[fieldState,setFieldState]=useState('准备粒子云'),[form,setForm]=useState('');
 const appRef=useRef<HTMLDivElement>(null);
 useButtonFeedback(appRef,theme==='holo'&&!!auth?.authenticated);
 const onState=useCallback((value:string)=>setFieldState(value),[]),onForm=useCallback((value:string)=>setForm(value),[]);
 const notify=useCallback((message:string)=>setNotice(message),[]);
 const routeRef=useRef({page,selection});routeRef.current={page,selection};
 const [selectionIssue,setSelectionIssue]=useState('');
 const [navigating,setNavigating]=useState(false),[navigationError,setNavigationError]=useState('');
 const leaveCoordinator=useRef(createLeaveGuardCoordinator()),historyRouter=useRef<ReturnType<typeof createGuardedHistory>|null>(null),navigationPending=useRef(false);
 const registerLeaveGuard=useCallback((guard:LeaveGuard)=>leaveCoordinator.current.register(guard),[]);
 const applyRoute=useCallback((href:string)=>{const url=new URL(href);const requested=url.searchParams.get('page'),next=navigation.some(item=>item[0]===requested)?requested!:'dashboard',id=url.searchParams.get('id')||undefined;routeRef.current={page:next,selection:id};setSelectionIssue('');setPage(next);setSelection(id);setSearch('');window.scrollTo(0,0);},[]);
 const selectedRecord=useRecordSelection({page,selection,store,enabled:!!auth?.authenticated});
 useEffect(()=>{if(auth?.authenticated&&selectedRecord.extraRecords.length)setStore(previous=>mergeExtraRecords(previous,selectedRecord.extraRecords));},[selectedRecord.extraRecords,auth?.authenticated]);
 // Keep the previous immutable-ID batches for unchanged record types. Versions are
 // checked both before and after loading, so a concurrent change is never
 // presented as a complete scan. Metrics are reloaded even when their rows are
 // unchanged: their input-proof projection also depends on account revisions and
 // the installation key, neither of which is part of the metric fingerprint.
 const refreshStatus=useCallback(async(force=false)=>{
   const generation=++scanGeneration.current;setLoading(true);
   try{
     const current=scanRef.current,before=(await api('record-scan-versions')).versions||{};
     const selected=kinds.filter(kind=>force||kind==='metrics'||!current.coverage[kind]||current.coverage[kind].changed||!sameScanVersion(current.versions[kind],before[kind]));
     const selectedSet=new Set<string>(selected),next:Record<string,WBRecord[]>={...current.rows},batches:Record<string,{cursor:string;hasMore:boolean}>={};
     await Promise.all(selected.map(async kind=>{const batch=await scanRecordBatch<WBRecord>(kind,(after,limit)=>api('records/'+kind+'?scan=id&limit='+limit+'&after='+encodeURIComponent(after)),'',scanLimits.current[kind]||20000);next[kind]=batch.items;batches[kind]=batch;}));
     const after=(await api('record-scan-versions')).versions||{},b=await api('bootstrap'),resolution=await resolveRecordSelection({...routeRef.current,store:next,enabled:true});
     if(generation!==scanGeneration.current)return false;
     const status=Object.fromEntries(kinds.map(kind=>{
       if(selectedSet.has(kind)){
         const batch=batches[kind],coverage=scanCoverage(next[kind].length,batch.cursor,batch.hasMore,before[kind],after[kind]);
         // Proof verification also depends on the account revision observed while
         // reading the metrics; account changes during the scan invalidate it.
         if(kind==='metrics'&&!sameScanVersion(before.accounts,after.accounts))coverage.changed=true;
         return [kind,coverage];
       }
       const previous=current.coverage[kind];
       return [kind,{...previous,changed:previous.changed||!sameScanVersion(current.versions[kind],before[kind])||!sameScanVersion(before[kind],after[kind])}];
     }));
     const versions={...current.versions};for(const kind of selected)versions[kind]=after[kind];
     scanRef.current={rows:next,versions,coverage:status};setCoverage(status);setStore(mergeExtraRecords(sortScannedRecords(next),resolution.extraRecords));setSelectionIssue(resolution.error);setCounts(b.counts||{});setHealth(b.health||null);setError('');
     return !Object.values(status).some(value=>value.changed);
   }catch(e){if(generation===scanGeneration.current){const status=Object.fromEntries(Object.entries(scanRef.current.coverage).map(([kind,value])=>[kind,{...value,changed:true}]));scanRef.current.coverage=status;setCoverage(status);setError((e as Error).message);}return false;}finally{if(generation===scanGeneration.current)setLoading(false);}
 },[]);
 const refresh=useCallback(async()=>{await refreshStatus();},[refreshStatus]);
 const refreshFull=useCallback(async()=>{await refreshStatus(true);},[refreshStatus]);
 const refreshStrict=useCallback(async()=>{if(!await refreshStatus())throw new Error('工作台列表刷新失败、数据在扫描期间变化或被新的刷新替代，请重试。');},[refreshStatus]);
 const loadMore=useCallback(async(kind:string)=>{if(!kinds.includes(kind as typeof kinds[number]))return;const current=scanRef.current,prior=current.coverage[kind];if(!prior?.hasMore||prior.changed)return;const generation=++scanGeneration.current;setLoading(true);try{const before=(await api('record-scan-versions')).versions||{};if(!sameScanVersion(current.versions[kind],before[kind]))throw new Error('数据在分页期间已变化，请刷新后继续加载。');const batch=await scanRecordBatch<WBRecord>(kind,(after,limit)=>api('records/'+kind+'?scan=id&limit='+limit+'&after='+encodeURIComponent(after)),prior.cursor,5000),after=(await api('record-scan-versions')).versions||{},rows=[...current.rows[kind],...batch.items],status=scanCoverage(rows.length,batch.cursor,batch.hasMore,before[kind],after[kind]);if(generation!==scanGeneration.current)return;if(status.changed)throw new Error('数据在分页期间已变化，请刷新后继续加载。');scanLimits.current[kind]=Math.max(scanLimits.current[kind]||20000,rows.length);const next={...current.rows,[kind]:rows},nextStatus=Object.fromEntries(kinds.map(name=>[name,name===kind?status:{...current.coverage[name],changed:current.coverage[name]?.changed||!sameScanVersion(current.versions[name],after[name])}]));scanRef.current={rows:next,versions:{...current.versions,[kind]:after[kind]},coverage:nextStatus};setCoverage(nextStatus);setStore(previous=>mergeExtraRecords(sortScannedRecords(next),findExtraRecords(previous,current.rows)));setError('');}catch(e){if(generation===scanGeneration.current){const nextStatus={...current.coverage,[kind]:{...prior,changed:true}};scanRef.current.coverage=nextStatus;setCoverage(nextStatus);setError((e as Error).message);}}finally{if(generation===scanGeneration.current)setLoading(false);}},[]);
 useEffect(()=>{api('auth/status').then(setAuth).catch(e=>setError(e.message));const url=new URL(location.href);const p=url.searchParams.get('page');if(navigation.some(n=>n[0]===p))setPage(p!);setSelection(url.searchParams.get('id')||undefined);const t=url.searchParams.get('theme')||localStorage.getItem('reader_workbench_theme');if(t&&['light','dark','holo'].includes(t)){setTheme(t);if(t!=='holo')setElegant(t);}setPaused(matchMedia('(prefers-reduced-motion: reduce)').matches);},[]);
 useEffect(()=>{if(auth?.authenticated)void refresh();},[auth,refresh]);
 useEffect(()=>{if(!auth?.authenticated)return;const timer=setInterval(()=>{void api('health').then(setHealth).catch(()=>setHealth((previous:any)=>({...previous,checkError:'最新健康检查失败，上次结果可能已过期。'})));},60000);return()=>clearInterval(timer);},[auth?.authenticated]);
 useEffect(()=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.remove('dark-mode');localStorage.setItem('reader_workbench_theme',theme);},[theme]);
 useEffect(()=>{if(!notice)return;const t=setTimeout(()=>setNotice(''),6500);return()=>clearTimeout(t);},[notice]);
 useEffect(()=>{const media=matchMedia('(prefers-reduced-motion: reduce)'),change=()=>{if(media.matches)setPaused(true);};media.addEventListener('change',change);return()=>media.removeEventListener('change',change);},[]);
 async function transition(action:()=>void|Promise<void>){
   if(navigationPending.current||historyRouter.current?.pending)return;
   navigationPending.current=true;setNavigating(true);setNavigationError('');
   try{await leaveCoordinator.current.run(action);}catch(cause){setNavigationError(cause instanceof Error?cause.message:'页面切换前保存失败，当前文稿已保留。');}finally{navigationPending.current=false;setNavigating(false);}
 }
 function navigate(next:string,id?:string){
   if(routeRef.current.page===next&&routeRef.current.selection===id&&!search.trim())return;
   void transition(()=>{const router=historyRouter.current,url=new URL(router?.current.url||location.href);url.searchParams.set('page',next);id?url.searchParams.set('id',id):url.searchParams.delete('id');const index=(router?.current.index??0)+1,state={...historyObject(history.state),[historyIndexKey]:index},position={url:url.href,state,index};history.pushState(state,'',url);router?.setCurrent(position);applyRoute(url.href);});
 }
 useEffect(()=>{
   const original=historyObject(history.state),index=historyIndex(original)??0,state={...original,[historyIndexKey]:index};history.replaceState(state,'',location.href);
   const router=createGuardedHistory({initial:{url:location.href,state,index},go:delta=>history.go(delta),replace:(state,url)=>history.replaceState(state,'',url),guard:()=>leaveCoordinator.current.run(()=>{}),commit:position=>{applyRoute(position.url);setNavigating(false);},onError:cause=>{setNavigationError(cause instanceof Error?cause.message:'后退前保存失败，当前文稿已保留。');setNavigating(false);}});historyRouter.current=router;
   const back=(event:PopStateEvent)=>{
     const state=historyObject(event.state),index=historyIndex(state),position={url:location.href,state,index};
     if(navigationPending.current&&!router.pending){const current=router.current,restored:HistoryPosition={...current,index:index??current.index,state:{...state,[historyIndexKey]:index??current.index}};history.replaceState(restored.state,'',restored.url);router.setCurrent(restored);return;}
     router.handlePop(position);if(router.pending){setNavigating(true);setNavigationError('');}
   };
   addEventListener('popstate',back);return()=>{removeEventListener('popstate',back);if(historyRouter.current===router)historyRouter.current=null;};
 },[applyRoute]);
 function chooseTheme(t:string){setTheme(t);if(t!=='holo')setElegant(t);const url=new URL(location.href);url.searchParams.set('theme',t);history.replaceState(history.state,'',url);const router=historyRouter.current;if(router&&!router.pending)router.setCurrent({...router.current,url:url.href});}
 const props:PageProps={store,refresh,refreshStrict,ownerId:auth?.user?.id,notify,navigate,selection,registerLeaveGuard,leaving:navigating,coverage,loadMore};
 if(!auth||error&&!auth.authenticated)return <div className="wb-auth app theme-dark"><Panel title="Reader 工作台"><p>{error||'正在连接工作台…'}</p>{error&&<button className="primary" onClick={()=>location.reload()}>重新连接</button>}</Panel></div>;
 if(!auth.authenticated)return <Login initialized={auth.initialized&&!auth.claimRequired} setupCodeRequired={!!auth.claimRequired||!!auth.setupCodeRequired} reclaim={!!auth.claimRequired} theme={theme} onTheme={chooseTheme} background={theme==='holo'?<Aurora speed={speed} intensity={intensity} density={density} paused={paused} regeneration={generation} onState={onState} onForm={onForm}/>:null} onSuccess={async()=>setAuth(await api('auth/status'))}/>;
 const title=navigation.find(x=>x[0]===page)?.[1]||'工作总览';

 return <div ref={appRef} className={'app wb-app theme-'+theme} data-motion={paused?'paused':'running'}>
 {theme==='holo'&&<Aurora speed={speed} intensity={intensity} density={density} paused={paused} regeneration={generation} onState={onState} onForm={onForm}/>}
 <aside className="sidebar glass"><a className="brand" href="/" onClick={e=>{e.preventDefault();navigate('dashboard');}}><strong className="brand-word">Reader</strong><strong className="brand-initial" aria-hidden>R</strong><span>自媒体工作台</span></a><nav aria-label="主导航">{navigation.map(([key,label,Icon])=><button title={label} key={key} disabled={navigating} className={'nav-item '+(page===key?'active':'')} aria-current={page===key?'page':undefined} onClick={()=>navigate(key)}><Icon size={25} weight={page===key?'fill':'regular'}/><span>{label}</span></button>)}</nav><button className="identity wb-identity" title="退出登录" aria-label="退出登录" disabled={navigating} onClick={()=>void transition(async()=>{await api('auth/logout',{method:'POST'});scanGeneration.current++;scanRef.current={rows:{},versions:{},coverage:{}};scanLimits.current={};setCoverage({});setStore({});setCounts({});setHealth(null);setAuth({initialized:true,authenticated:false});})}><span className="avatar">{auth.user?.name?.[0]||'J'}</span><span>{auth.user?.name||'Owner'}</span><SignOut size={18}/></button></aside>
 <div className="workspace"><header className="toolbar"><div className="search"><MagnifyingGlass size={21}/><input aria-label="搜索工作台" placeholder="搜索资讯、选题与稿件" value={search} onChange={e=>setSearch(e.target.value)}/>{loading&&<span className="wb-small">同步中</span>}</div><div className="appearance-controls"><div className="mode-switch"><button aria-pressed={theme!=='holo'} className={theme!=='holo'?'selected':''} onClick={()=>chooseTheme(elegant)}>优雅</button><button aria-pressed={theme==='holo'} className={theme==='holo'?'selected':''} onClick={()=>chooseTheme('holo')}>炫技</button></div><button className="icon-button appearance-toggle" aria-label={theme==='dark'?'切换浅色模式':theme==='holo'?'切换优雅深色模式':'切换深色模式'} onClick={()=>chooseTheme(theme==='dark'?'light':'dark')}>{theme==='dark'?<Sun size={21}/>:<Moon size={21}/>}</button><button className="icon-button" aria-label="外观设置" aria-expanded={controls} onClick={()=>setControls(!controls)}><SlidersHorizontal size={22}/></button></div></header>
 <main className="wb-main"><div className="wb-page-heading"><div><p className="wb-eyebrow">READER WORKSPACE</p><h1>{title}</h1></div><div className="wb-actions"><button className="wb-button" disabled={loading} onClick={refreshFull}>刷新数据</button>{page==='dashboard'&&<button className="primary" onClick={()=>navigate('read')}>进入阅读中心 <ArrowRight size={20}/></button>}</div></div>{error&&<div className="wb-alert" role="alert">{error}<button onClick={refreshFull}>重试</button></div>}
 {Object.values(coverage).some(value=>value.hasMore||value.changed)&&<section className="wb-alert" role="status"><strong>部分记录尚未完整载入</strong><p>列表筛选、关联和基于已载入记录的汇总只覆盖当前范围。按需继续加载；若数据在分页期间发生变化，请刷新。分页不是数据库事务快照。</p>{kinds.filter(kind=>coverage[kind]?.hasMore||coverage[kind]?.changed).map(kind=><div className="wb-actions" key={kind}><span>{scanKindName(kind)}：已载入 {coverage[kind].loaded} / 上次检查 {coverage[kind].total}{coverage[kind].changed?' · 数据已变化或加载受阻':''}</span>{coverage[kind].changed?<button type="button" disabled={loading} onClick={refreshFull}>刷新后重试</button>:<button type="button" disabled={loading} onClick={()=>void loadMore(kind)}>继续加载 {scanKindName(kind)}</button>}</div>)}</section>}
 {(selectedRecord.error||selectionIssue)&&<p className="wb-alert" role="alert">{selectedRecord.error||selectionIssue}</p>}
 {navigating&&<p className="wb-muted" role="status">正在保存并继续切换…</p>}{navigationError&&<p className="wb-alert" role="alert">{navigationError}<button type="button" onClick={()=>setNavigationError('')}>保留当前页</button></p>}
 {search.trim()&&<WorkbenchSearch query={search} onOpen={record=>{try{setStore(previous=>mergeExtraRecords(previous,[record]));const target=recordDestination(record);navigate(target.page,target.id);}catch(error){notify((error as Error).message);}}}/>}
 {page==='create'?<div hidden={!!search.trim()}><CreationPage key={selection||'current-project'} {...props}/></div>:!search.trim()&&(page==='dashboard'?<Dashboard {...props} counts={counts} health={health} serviceError={error}/>:page==='read'?<ReadingPage {...props}/>:page==='topics'?<TopicsPage {...props}/>:page==='publish'?<PublishPage {...props}/>:page==='analytics'?<AnalyticsPage {...props}/>:<SettingsPage {...props}/>)}
 </main></div>
 {controls&&<section className="appearance-panel glass"><div className="panel-heading"><h2>外观</h2><button className="icon-button" aria-label="关闭外观设置" onClick={()=>setControls(false)}>×</button></div><div className="theme-choices">{[['light','浅色'],['dark','深色'],['holo','全息']].map(([t,label])=><button key={t} className={theme===t?'chosen':''} onClick={()=>chooseTheme(t)}>{label}</button>)}</div>{theme==='holo'&&<><div className="field-state"><i/>{paused?'粒子云已暂停':fieldState}</div><p className="cloud-form">{form}<span>{paused?'形态定格':'实时演化'}</span></p>{[['流动速度',speed,setSpeed,.2,2,.1],['粒子亮度',intensity,setIntensity,.4,2,.05],['粒子密度',density,setDensity,.3,1,.05]].map(([label,value,setter,min,max,step])=><label key={String(label)} className="slider-label">{String(label)}<span>{Number(value).toFixed(2)}</span><input aria-label={String(label)} type="range" min={Number(min)} max={Number(max)} step={Number(step)} value={Number(value)} onChange={e=>(setter as (n:number)=>void)(Number(e.target.value))}/></label>)}<div className="field-actions"><button onClick={()=>setPaused(!paused)}>{paused?<Play/>:<Pause/>}{paused?'继续流动':'暂停流动'}</button><button onClick={()=>{setGeneration(n=>n+1);setPaused(false);}}><Shuffle/>新的形态</button></div></>}<p className="appearance-caption">外观变化，内容始终一致。</p></section>}
 {notice&&<div role="status" className="toast">{notice}<button aria-label="关闭提示" onClick={()=>setNotice('')}>×</button></div>}
 </div>;
}
function mergeExtraRecords(store:Record<string,WBRecord[]>,records:WBRecord[]){let next=store;for(const record of records){const rows=next[record.kind]||[],existing=rows.find(item=>item.id===record.id);if(existing&&existing.revision>=record.revision)continue;if(next===store)next={...store};next[record.kind]=existing?rows.map(item=>item.id===record.id?record:item):[record,...rows];}return next;}
function sortScannedRecords(store:Record<string,WBRecord[]>){return Object.fromEntries(Object.entries(store).map(([kind,rows])=>[kind,[...rows].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||a.id.localeCompare(b.id))]));}
function findExtraRecords(previous:Record<string,WBRecord[]>,next:Record<string,WBRecord[]>){const ids=Object.fromEntries(Object.entries(next).map(([kind,rows])=>[kind,new Set(rows.map(row=>row.id))]));return Object.entries(previous).flatMap(([kind,rows])=>rows.filter(row=>!ids[kind]?.has(row.id)));}
function scanKindName(kind:string){return ({articles:'阅读素材',topics:'选题',projects:'创作项目',variants:'平台稿',accounts:'账号',metrics:'指标',tasks:'任务',sources:'订阅源',connectors:'连接器',models:'模型',search:'搜索服务',assets:'素材',analyses:'分析',formatPresets:'公众号排版预设'} as Record<string,string>)[kind]||kind;}
