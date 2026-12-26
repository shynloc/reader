'use client';
import {useEffect,useMemo,useRef,useState} from 'react';
import {api,type PageProps,type WBRecord} from './api';
import {Empty,Field,Panel,Tag} from './UI';
import {PublicationControls} from './PublicationControls';
import {TaskCalendar} from './TaskCalendar';
import {BatchPublish} from './BatchPublish';
import {SinglePublishPreview} from './SinglePublishPreview';
import {ManualWechatHtmlCopy} from './ManualWechatHtmlCopy';
import {formatZonedTime,possibleInstants,zonedInput,zonedInputToUTC} from '@/lib/workbench/zoned-time';

const text=(value:unknown)=>typeof value==='string'?value:'';
const canonical=(value:string)=>({x:'x_post',thread:'x_thread',xarticle:'x_article',blog:'wordpress'}[value]||value);
const accountPlatform=(value:string)=>value.startsWith('x_')?'x':value==='wordpress'?'blog':value;
const platformNames:Record<string,string>={wechat:'微信公众号',x_post:'X 普通帖',x_thread:'X 串帖',x_article:'X 长文章',wordpress:'WordPress',manual:'人工发布'};
const taskNames:Record<string,string>={scheduled:'已排期',queued:'等待执行',draft:'草稿已保存',running:'执行中',submitted:'已提交',uncertain:'结果待核验',published:'已发布',failed:'失败',manual:'人工发布待办',cancelled:'已取消',pending:'等待执行',partial:'部分完成'};
const actionNames:Record<string,string>={draft:'保存草稿',publish:'立即发布',schedule:'定时发布',manual:'创建人工发布待办'};
const safeLink=(value:unknown)=>{try{const url=new URL(text(value));return ['http:','https:'].includes(url.protocol)?url.href:undefined;}catch{return undefined;}};
const hasTool=(tools:string[],name:string)=>tools.filter(tool=>tool===name||tool.endsWith('_'+name)).length===1;
type Inspection={key:string;result?:any;error?:string;at:string};
function capability(inspection:Inspection|undefined,connector:WBRecord|undefined,platform:string,action:string){
 if(action==='manual')return '';
 if(!connector||connector.data.enabled===false)return '目标账号尚未关联启用的发布连接，可创建人工待办。';
 if(!inspection)return '先检查连接器的实际可用操作。';
 if(inspection.error)return inspection.error;
 const result=inspection.result;if(!result?.connected)return '连接尚未核验。';
 const effective=action==='schedule'?'publish':action;
 if(result.transport==='http'||result.transport==='wordpress')return result.capabilities?.platforms?.map(canonical).includes(platform)&&result.capabilities?.actions?.includes(effective)?'':'连接器未声明此平台或操作的可用能力。';
 const tools:string[]=result.tools||[],required=platform==='wechat'?['create_draft',...(effective==='publish'?['publish_draft']:[])]:platform==='x_article'?['create_article_draft',...(effective==='publish'?['publish_article']:[])]:['x_post','x_thread'].includes(platform)?[effective==='draft'?'save_draft':'create_post']:[];
 if(!required.length)return '此平台暂无可核验的直连能力，请使用人工待办。';
 return required.every(name=>hasTool(tools,name))?'':'连接器缺少 '+required.filter(name=>!hasTool(tools,name)).join('、')+'。';
}
function taskTime(task:WBRecord,accounts:WBRecord[]){
 if(!task.data.scheduledAt)return task.data.businessDate?'实际业务日期 '+task.data.businessDate:'即时任务';
 const zone=text(task.data.scheduleTimezone)||text(accounts.find(a=>a.id===task.data.accountId)?.data.timezone)||'UTC';
 try{return formatZonedTime(task.data.scheduledAt,zone);}catch{return task.data.scheduledAt+' · 时区配置待修正';}
}
function ManualFrozenCopy({task,notify}:{task:WBRecord;notify:(message:string)=>void}){
 const snapshot=task.data.snapshot&&typeof task.data.snapshot==='object'&&!Array.isArray(task.data.snapshot)?task.data.snapshot:null;
 async function copy(field:'title'|'body'){
  const value=snapshot?.[field];if(typeof value!=='string'||!value)return;
  try{if(!navigator.clipboard?.writeText)throw Error('clipboard unavailable');await navigator.clipboard.writeText(value);notify(field==='title'?'已复制冻结标题。':'已复制冻结正文源文本。');}catch{notify('复制失败，请在下方冻结版本中手动选择并复制。');}
 }
 return <div className="wb-frozen-copy"><p className="wb-muted">以下复制的是创建待办时保存的标题和正文源文本，与当前稿件后续修改相互独立。正文是 Markdown 源文本，不是平台排版 HTML；图片内容未随人工待办冻结，私有素材链接需要工作台登录，发布时请自行处理图片。</p><div className="wb-actions"><button type="button" className="wb-button" disabled={typeof snapshot?.title!=='string'||!snapshot.title} onClick={()=>void copy('title')}>复制冻结标题</button><button type="button" className="wb-button" disabled={typeof snapshot?.body!=='string'||!snapshot.body} onClick={()=>void copy('body')}>复制冻结正文</button></div>{snapshot?.platform==='wechat'&&<ManualWechatHtmlCopy task={task} notify={notify}/>}{!snapshot&&<p className="wb-muted" role="status">此历史任务没有可读取的冻结快照，无法复制；请查看原稿核对。</p>}</div>;
}
export function PublishPage(props:PageProps){
 const {store,refresh,notify,selection,navigate,ownerId}=props;
 const [view,setView]=useState('publish');
 const [directTask,setDirectTask]=useState<WBRecord|null>(null),ownerRef=useRef(ownerId);
 useEffect(()=>{ownerRef.current=ownerId;setDirectTask(null);},[ownerId]);
 const variants=store.variants||[],loadedTasks=(store.tasks||[]).filter(task=>task.data.type==='publish'),loadedDirect=directTask&&loadedTasks.find(task=>task.id===directTask.id),tasks=directTask&&(!loadedDirect||directTask.revision>loadedDirect.revision)?[...loadedTasks.filter(task=>task.id!==directTask.id),directTask]:loadedTasks;
 const [variantId,setVariant]=useState(''),[accountId,setAccount]=useState(''),[date,setDate]=useState(''),[action,setAction]=useState('manual'),[busy,setBusy]=useState(false),[filter,setFilter]=useState('all'),[selectedTask,setSelectedTask]=useState(''),[choice,setChoice]=useState<''|'earlier'|'later'>('');
 const [inspections,setInspections]=useState<Record<string,Inspection>>({});
 const variant=variants.find(item=>item.id===variantId),platform=canonical(text(variant?.data.platform));
 const accounts=(store.accounts||[]).filter(account=>!variant||platform==='manual'||accountPlatform(canonical(text(account.data.platform)))===accountPlatform(platform));
 const account=accounts.find(item=>item.id===accountId),zone=text(account?.data.timezone),connector=(store.connectors||[]).find(item=>item.id===account?.data.connectorId),key=connector?connector.id+':'+connector.revision:'';
 const inspection=inspections[key];
 useEffect(()=>{if(selection){const task=tasks.find(item=>item.id===selection);if(task){setView('publish');setSelectedTask(task.id);setVariant(task.data.variantId);setAccount(task.data.accountId);setFilter('all');}else if((store.tasks||[]).some(item=>item.id===selection)){setView('calendar');}else if(variants.some(item=>item.id===selection)){setView('publish');setVariant(selection);setSelectedTask('');}}},[selection,store.tasks,store.variants]);
 useEffect(()=>{if(accountId&&!accounts.some(item=>item.id===accountId))setAccount('');},[variantId,accounts,accountId]);
 const schedule=useMemo(()=>{if(action!=='schedule')return {choices:[] as string[],utc:'',error:''};try{if(!date)return {choices:[],utc:'',error:'请选择账号当地的发布时间。'};const choices=possibleInstants(date,zone);return {choices,utc:zonedInputToUTC(date,zone,choice||undefined),error:''};}catch(error){return {choices:(()=>{try{return possibleInstants(date,zone);}catch{return [];}})(),utc:'',error:(error as Error).message};}},[action,date,zone,choice]);
 const capabilityError=capability(inspection,connector,platform,action);
 const identityMismatch=inspection?.result?.identity&&accountPlatform(platform)==='x'&&text(account?.data.handle)&&text(inspection.result.identity.username).replace(/^@/,'').toLowerCase()!==text(account?.data.handle).replace(/^@/,'').toLowerCase();
 const blocked=capabilityError||(action!=='manual'&&identityMismatch?'连接器中的X账号与当前目标账号不一致。':'')||(action==='schedule'?schedule.error:'');
 async function inspect(){if(!connector)return;setBusy(true);try{const result=await api('test',{method:'POST',body:JSON.stringify({kind:'connectors',id:connector.id})});setInspections(previous=>({...previous,[key]:{key,result,at:new Date().toISOString()}}));notify(result.message||'已读取连接器实际能力。');}catch(error){setInspections(previous=>({...previous,[key]:{key,error:(error as Error).message,at:new Date().toISOString()}}));notify((error as Error).message);}finally{setBusy(false);}}
 async function enqueue(event:React.FormEvent){event.preventDefault();if(!variant||!account||blocked)return;setBusy(true);try{
  if(action==='schedule'&&(!schedule.utc||Date.parse(schedule.utc)<=Date.now()))throw new Error('请选择未来的发布时间。');
  const result=await api('publish',{method:'POST',body:JSON.stringify({variantId,accountId,action,revision:variant.revision,...(action==='schedule'?{scheduledAt:schedule.utc,scheduleLocalTime:date,scheduleDisambiguation:choice||undefined}:{})})});
  if(result.item?.data?.type==='publish')setDirectTask(result.item);setSelectedTask(result.item?.id||'');await refresh();notify(result.message||'任务已保存。');
 }catch(error){notify((error as Error).message);}finally{setBusy(false);}}
 async function refreshTasks(){await refresh();if(!directTask||!ownerId)return;try{const value=await api('records/tasks/'+encodeURIComponent(directTask.id),{headers:{'X-Workbench-Expected-Owner':ownerId}});if(ownerRef.current===ownerId&&value.item?.data?.type==='publish')setDirectTask(value.item);}catch(error){notify('分发记录刷新受阻：'+(error instanceof Error?error.message:'请稍后重试。'));}}
 async function cancel(task:WBRecord){setBusy(true);try{await api('publication-action',{method:'POST',body:JSON.stringify({taskId:task.id,revision:task.revision,action:'cancel'})});await refreshTasks();}catch(error){notify((error as Error).message);}finally{setBusy(false);}}
 const list=tasks.filter(task=>filter==='all'||task.data.status===filter);
 return <div className="wb-stack"><div className="wb-tabs"><button className={view==='publish'?'selected':''} onClick={()=>setView('publish')}>发布与记录</button><button className={view==='batch'?'selected':''} onClick={()=>setView('batch')}>批次分发</button><button className={view==='calendar'?'selected':''} onClick={()=>setView('calendar')}>内容日历</button></div>{view==='batch'?<BatchPublish {...props} onViewTask={task=>{setDirectTask(task);setSelectedTask(task.id);setFilter('all');setView('publish');}}/>:view==='calendar'?<TaskCalendar store={store} refresh={refresh} notify={notify} navigate={navigate} selection={selection}/>:<><div className="wb-two"><Panel title="准备分发"><form className="wb-form" onSubmit={enqueue}>
  <Field label="平台稿件"><select required value={variantId} onChange={event=>{setVariant(event.target.value);setAccount('');}}><option value="">选择已保存的平台稿件</option>{variants.map(item=><option key={item.id} value={item.id}>{platformNames[canonical(text(item.data.platform))]||item.data.platform} · {item.data.title||'未命名稿件'}</option>)}</select></Field>
  <Field label="目标账号"><select required value={accountId} onChange={event=>{setAccount(event.target.value);setChoice('');}}><option value="">选择目标账号</option>{accounts.map(item=><option key={item.id} value={item.id} disabled={item.data.enabled===false}>{item.data.name||item.data.handle}{item.data.enabled===false?' · 已停用':''}</option>)}</select></Field>
  {account&&<div className="wb-note"><p>账号时区：{zone||'尚未设置，定时发布前请先配置'}</p><p className="wb-muted">发布连接：{connector?.data.name||'未关联'}</p>{connector&&<button type="button" className="wb-button" disabled={busy} onClick={inspect}>检查可用操作</button>}{inspection&&<p className={inspection.error?'wb-alert':'wb-muted'}>{inspection.error||inspection.result?.message} · {new Date(inspection.at).toLocaleString()}</p>}</div>}
  <Field label="操作"><select value={action} onChange={event=>setAction(event.target.value)}>{Object.entries(actionNames).map(([value,label])=><option value={value} key={value} disabled={value!=='manual'&&(!connector||connector.data.enabled===false||!!inspection&&!!capability(inspection,connector,platform,value))}>{value==='draft'&&['x_post','x_thread'].includes(platform)?'保存到连接器草稿':label}</option>)}</select></Field>
  {action==='schedule'&&<><Field label={'发布时间 · '+(zone||'请先设置账号时区')}><input type="datetime-local" required value={date} min={zone?(()=>{try{return zonedInput(Date.now(),zone);}catch{return undefined;}})():undefined} onChange={event=>{setDate(event.target.value);setChoice('');}}/></Field>{schedule.choices.length>1&&<Field label="该当地时间因夏令时结束出现两次"><select value={choice} required onChange={event=>setChoice(event.target.value as typeof choice)}><option value="">明确选择一次</option><option value="earlier">较早：{schedule.choices[0]}</option><option value="later">较晚：{schedule.choices.at(-1)}</option></select></Field>}{schedule.utc&&<p className="wb-muted">账号当地时间：{formatZonedTime(schedule.utc,zone)}<br/>执行时刻（UTC）：{schedule.utc}<br/>执行方：工作台定时执行器</p>}</>}
  {blocked&&<p className="wb-muted" role="status">{blocked}</p>}
  <p className="wb-muted">创建任务时冻结当前稿件修订、账号和时间，后续源稿修改不会改变已创建的任务。保存草稿与公开发布分别记录。</p>
  <button className="primary" disabled={busy||!variant||!account||!!blocked}>{busy?'处理中…':action==='publish'?'确认发布到所选账号':'创建任务'}</button>
 </form></Panel><Panel title="稿件检查">{variant?<><SinglePublishPreview key={variant.id+':'+variant.revision} variant={variant}/><button className="wb-button" onClick={()=>navigate('create',variant.id)}>返回此平台版本</button></>:<Empty title="选择稿件查看内容">创作中心保存的平台版本会出现在这里。</Empty>}</Panel></div>
 <Panel title="分发记录" action={<select aria-label="筛选发布状态" value={filter} onChange={event=>setFilter(event.target.value)}><option value="all">全部状态</option>{Object.entries(taskNames).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>}>
  {selectedTask&&!tasks.some(task=>task.id===selectedTask)&&<p className="wb-alert">目标发布记录已移除或不在当前记录范围。</p>}
  {list.length?list.map(task=><article className="wb-stack wb-note" key={task.id} style={selectedTask===task.id?{outline:'1px solid var(--accent)'}:undefined}><div className="wb-list-row"><div><h3>{task.data.title||'发布任务'}</h3><p className="wb-muted">{(store.accounts||[]).find(item=>item.id===task.data.accountId)?.data.name||'原账号不可用'} · {taskTime(task,store.accounts||[])}</p><p className="wb-muted">{task.data.message||task.data.lastError||''}</p></div><Tag>{taskNames[task.data.status]||task.data.status}</Tag></div>
   <div className="wb-actions">{task.data.status==='published'&&<button className="wb-button" onClick={()=>navigate('analytics',task.id)}>记录这篇的数据</button>}{safeLink(task.data.resultUrl)&&<a className="wb-button" href={safeLink(task.data.resultUrl)} target="_blank" rel="noreferrer">查看发布结果 ↗</a>}<button className="wb-button" onClick={()=>navigate('create',task.data.variantId)}>查看当前平台稿件</button>{['scheduled','queued','manual','pending'].includes(task.data.status)&&<button className="wb-button" disabled={busy} onClick={()=>cancel(task)}>取消任务</button>}<PublicationControls task={task} refresh={refreshTasks} notify={notify} variants={store.variants||[]}/></div>
   <details open={selectedTask===task.id}><summary>冻结版本与执行详情</summary><div className="wb-stack"><p className="wb-muted">任务 {task.id} · 稿件修订 {task.data.variantRevision} · 发起者 {task.data.createdBy||'未提供'} · 执行方 工作台</p><p>平台内容标识：{task.data.remoteId||task.data.platformId||'尚未取得'}<br/>平台草稿标识：{task.data.remoteDraftId||'尚未取得'}</p><p className="wb-muted">当前阶段：{task.data.action==='manual'&&task.data.status==='published'?'已完成（人工回填）':task.data.stage||'等待操作'} · 核验来源：{task.data.verificationSource||'尚未核验'}</p>{task.data.partialResults?.length>0&&<div><h4>已完成的部分</h4>{task.data.partialResults.map((part:any,index:number)=><p key={index}>第 {Number(part.index??index)+1} 条：{part.remoteId||'未知标识'} {safeLink(part.resultUrl)&&<a href={safeLink(part.resultUrl)} target="_blank" rel="noreferrer">查看 ↗</a>}</p>)}</div>}{task.data.action==='manual'&&<ManualFrozenCopy task={task} notify={notify}/>}<pre className="wb-pre">{text(task.data.snapshot?.body)}</pre>{task.data.calls?.length>0&&<pre className="wb-pre">{JSON.stringify(task.data.calls,null,2)}</pre>}</div></details>
  </article>):<Empty title="还没有分发记录">保存平台稿件后，选择账号与发布动作。</Empty>}
 </Panel></>}</div>;
}
