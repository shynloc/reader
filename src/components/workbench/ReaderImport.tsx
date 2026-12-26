'use client';
import {useState} from 'react';
import {api,type PageProps} from './api';
import {Field,Panel,Tag} from './UI';

type ReadingState={readIds:(number|string)[];starIds:(number|string)[]};
function readingState(value:any):ReadingState{
 const parse=(input:unknown)=>{const result=typeof input==='string'?JSON.parse(input):input;if(!Array.isArray(result)||result.length>100000||result.some(v=>!/^\d+$/.test(String(v))))throw new Error('阅读标记必须是旧 Reader 数字 ID 数组，最多100000项。');return result;};
 if(!value||typeof value!=='object')throw new Error('标记文件必须是 JSON 对象。');
 return {readIds:parse(value.readIds??value.reader_read_ids??[]),starIds:parse(value.starIds??value.reader_star_ids??[])};
}
export function ReaderImport({refresh,notify}:Pick<PageProps,'refresh'|'notify'>){
 const [source,setSource]=useState('reader-database-baseline'),[bundle,setBundle]=useState<any>(),[name,setName]=useState(''),[report,setReport]=useState<any>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [marks,setMarks]=useState<ReadingState>(),[markReport,setMarkReport]=useState<any>();
 async function readBundle(file:File){setReport(null);setError('');try{if(file.size>24_000_000)throw new Error('单个业务包最多24MB，请使用服务端CLI分批迁移更大的历史。');setBundle(JSON.parse(await file.text()));setName(file.name);setSource('reader-business-bundle');}catch(e){setBundle(undefined);setError((e as Error).message);}}
 async function run(dryRun:boolean){setBusy(true);setError('');try{const result=await api('import',{method:'POST',body:JSON.stringify({source,bundle:source==='reader-business-bundle'?bundle:undefined,dryRun})});setReport(result);if(!dryRun){await refresh();notify(result.message||'Reader 业务历史已导入，已有记录保留。');}}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 async function readMarks(file:File){setError('');setMarkReport(null);try{if(file.size>5_000_000)throw new Error('标记文件最多5MB。');setMarks(readingState(JSON.parse(await file.text())));}catch(e){setMarks(undefined);setError((e as Error).message);}}
 function browserMarks(){setError('');setMarkReport(null);try{setMarks(readingState({reader_read_ids:localStorage.getItem('reader_read_ids')||'[]',reader_star_ids:localStorage.getItem('reader_star_ids')||'[]'}));}catch(e){setError((e as Error).message);}}
 async function applyMarks(){if(!marks)return;setBusy(true);setError('');try{const result=await api('import',{method:'POST',body:JSON.stringify({source:'reader-reading-state',state:marks})});setMarkReport(result);await refresh();notify('阅读标记映射完成；未匹配项目保留在报告中。');}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
 return <Panel title="Reader 原库历史与阅读标记"><div className="wb-stack">
  <p className="wb-muted">按原主题、日报日期和条目映射导入。已有文稿、阅读状态和归档保留。随代码附带的原库业务快照为2026年10月28日导出；更新快照可通过JSON文件预览后导入。</p>
  <Field label="历史来源"><select disabled={busy} value={source} onChange={e=>{setSource(e.target.value);setReport(null);}}><option value="reader-database-baseline">已核验的原库业务快照</option><option value="reader-business-bundle">上传的业务 JSON 包{name?' · '+name:''}</option></select></Field>
  <Field label="上传 Reader 业务包"><input disabled={busy} type="file" accept=".json,application/json" onChange={e=>{const file=e.target.files?.[0];if(file)void readBundle(file);e.target.value='';}}/></Field>
  <button className="wb-button" disabled={busy||source==='reader-business-bundle'&&!bundle} onClick={()=>run(true)}>{busy?'处理中…':'预览原库历史迁移'}</button>
  {report&&<div className="wb-stack"><p>{report.message}</p><p className="wb-muted">来源范围：{report.source?.complete?'完整数据库业务导出':'部分数据'} · 导出时间 {report.source?.exportedAt||'未提供'}</p><div className="wb-actions">{Object.entries(report.counts||{}).map(([key,value])=><Tag key={key}>{key}：{String(value)}</Tag>)}</div><div className="wb-table-wrap"><table><thead><tr><th>对象</th><th>{report.dryRun?'预计新增':'新增'}</th><th>已有并保留</th></tr></thead><tbody>{Object.keys(report.created||{}).map(key=><tr key={key}><td>{key}</td><td>{report.created[key]}</td><td>{report.preserved?.[key]??0}</td></tr>)}</tbody></table></div>{report.warnings?.map((warning:any,index:number)=><p key={index} className="wb-muted">{typeof warning==='string'?warning:warning.message}</p>)}{report.dryRun&&<button className="primary" disabled={busy} onClick={()=>run(false)}>确认导入这份 Reader 历史</button>}</div>}
  <hr/>
  <h3>迁入旧 Reader 的已读与收藏</h3><p className="wb-muted">先导入业务历史以建立旧数字ID映射，再确认迁入标记。浏览器读取仅覆盖当前域名；其他设备或旧域名的标记需要从原浏览器导出为JSON。只增加已读／收藏，不会清除当前标记。</p>
  <div className="wb-actions"><button className="wb-button" disabled={busy} onClick={browserMarks}>读取当前浏览器的旧标记</button><label className="wb-button">上传阅读标记 JSON<input type="file" hidden accept=".json,application/json" disabled={busy} onChange={e=>{const file=e.target.files?.[0];if(file)void readMarks(file);e.target.value='';}}/></label></div>
  {marks&&<div className="wb-stack"><p>待映射：已读 {marks.readIds.length} 项 · 收藏 {marks.starIds.length} 项</p><button className="wb-button" disabled={busy||!marks.readIds.length&&!marks.starIds.length} onClick={applyMarks}>确认映射并保存阅读标记</button></div>}
  {markReport&&<details open><summary>查看阅读标记迁移结果</summary><pre className="wb-pre">{JSON.stringify(markReport,null,2)}</pre></details>}
  {error&&<p className="wb-alert" role="alert">{error}</p>}
 </div></Panel>;
}
