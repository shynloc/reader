'use client';
import {useEffect,useState} from 'react';
import {Panel,Field} from './UI';
import type {SiteAnalyticsSummary} from '@/lib/analytics';

/** Detailed legacy statistics are an authenticated Owner view, never a public status widget. */
export function SiteAnalytics(){
  const [days,setDays]=useState(14),[reload,setReload]=useState(0),[data,setData]=useState<SiteAnalyticsSummary|null>(null),[busy,setBusy]=useState(true),[error,setError]=useState('');
  useEffect(()=>{
    const controller=new AbortController();setBusy(true);setError('');
    (async()=>{try{
      const response=await fetch('/api/analytics?days='+days,{credentials:'same-origin',cache:'no-store',signal:controller.signal});
      const value=await response.json();if(!response.ok)throw new Error(value.error||'访问分析暂时不可用。');if(!controller.signal.aborted)setData(value);
    }catch(cause){if(!controller.signal.aborted){setData(null);setError(cause instanceof Error?cause.message:'访问分析暂时不可用。');}}
    finally{if(!controller.signal.aborted)setBusy(false);}})();return()=>controller.abort();
  },[days,reload]);
  return <Panel title="网站访问分析（Owner）" action={<button className="wb-button" disabled={busy} onClick={()=>setReload(value=>value+1)}>刷新访问分析</button>}>
    <p className="wb-muted">原有访问统计在此保留，仅所有者可读。公开状态页只提供日报更新与基础状态；历史统计行未删除。</p>
    <Field label="统计窗口"><select value={days} onChange={event=>setDays(Number(event.target.value))}>{[7,14,30,90].map(value=><option value={value} key={value}>最近{value}天</option>)}</select></Field>
    {busy&&<p role="status">正在读取访问分析…</p>}{error&&<p className="wb-alert" role="alert">{error}</p>}
    {data&&!error&&<div className="wb-stack">
      <p>累计PV {data.total_views} · 会话 {data.total_sessions} · 今日PV {data.today_views}</p>
      <p className="wb-muted">窗口内停留均值 {data.dwell.avg_seconds}s · 中位 {data.dwell.p50_seconds}s · 样本 {data.dwell.samples}</p>
      <details open><summary>访问路径</summary>{data.top_paths.length?<div className="wb-table-wrap"><table><thead><tr><th>路径</th><th>访问</th></tr></thead><tbody>{data.top_paths.map(row=><tr key={row.path}><td><code style={{overflowWrap:'anywhere',wordBreak:'break-all'}}>{row.path}</code></td><td>{row.views}</td></tr>)}</tbody></table></div>:<p className="wb-muted">暂无记录。</p>}</details>
      <details><summary>来源域名与UTM</summary><ul>{data.top_referrers.map(row=><li key={row.host}>{row.host} · {row.views}</li>)}</ul><ul>{data.top_utm_sources.map(row=><li key={row.source}>{row.source} · {row.views}</li>)}</ul></details>
      <details><summary>最近有记录日期的PV</summary><ul>{data.daily.map(row=><li key={row.day}>{row.day} · {row.views}</li>)}</ul></details>
    </div>}
  </Panel>;
}
