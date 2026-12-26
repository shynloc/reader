'use client';
import {useState} from 'react';
import {api,type PageProps} from './api';
import {Panel} from './UI';
export function LegacyDateRepair({refresh,notify}:Pick<PageProps,'refresh'|'notify'>){
 const [report,setReport]=useState<any>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 async function run(dryRun:boolean){setBusy(true);setError('');try{const result=await api('import',{method:'POST',body:JSON.stringify({source:'legacy-date-repair',dryRun})});setReport(result);if(!dryRun){await refresh();notify(result.message);}}catch(error){setError((error as Error).message);}finally{setBusy(false);}}
 return <Panel title="核对历史行动的日期语义"><p className="wb-muted">旧版迁入器曾将X工作台的快照更新时间写成行动截止日期。本工具只检查已知旧迁入记录：未编辑且严格符合旧配方的记录可清除这项错误截止日期；原快照时间、正文和完成状态保留。你重新安排或编辑过的记录会保留并单列。</p><button className="wb-button" disabled={busy} onClick={()=>run(true)}>预览历史日期核对</button>{report&&<div className="wb-stack"><p>{report.message}</p><p>可修正 {report.eligible} · 已修正 {report.repaired} · 需人工核对 {report.suspicious} · 已保留 {report.skipped}</p>{report.dryRun&&report.eligible>0&&<button className="primary" disabled={busy} onClick={()=>run(false)}>确认修正未编辑的错误截止日期</button>}<details><summary>逐条核对报告</summary><pre className="wb-pre">{JSON.stringify(report.items,null,2)}</pre></details></div>}{error&&<p className="wb-alert" role="alert">{error}</p>}</Panel>;
}
