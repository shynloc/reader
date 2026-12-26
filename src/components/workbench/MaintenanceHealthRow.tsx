'use client';
import {Tag} from './UI';
import type {MaintenanceReport} from '@/lib/workbench/maintenance-health';
import type {PageProps} from './api';

const labels:Record<string,string>={ok:'正常',success:'成功',completed:'已完成',ready:'已产出',running:'执行中',failed:'失败',error:'失败',blocked:'受阻',paused:'已暂停',disabled:'已停用',queued:'等待执行',pending:'等待执行',waiting:'等待执行',scheduled:'已排期',idle:'暂无执行',no_new_content:'暂无新内容',cancelled:'已取消',unknown:'状态未明',stale:'上报已过期',invalid:'证据无效',overdue:'计划已延迟',not_connected:'待接入'};
const time=(value:unknown)=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleString():'未提供';
const outputPages:Record<string,[string,string]>={articles:['read','阅读素材'],topics:['topics','选题'],projects:['create','创作项目'],variants:['create','平台稿件'],metrics:['analytics','指标'],analyses:['analytics','分析'],tasks:['publish','运营任务']};
type Role={id:string;name?:string;label?:string;status:string;report?:MaintenanceReport|null};

export function MaintenanceHealthRow({role,navigate}:{role:Role;navigate:PageProps['navigate']}){
 const report=role.report;
 return <div className="wb-list-row wb-health-report"><div><h3>{role.name||role.label||role.id}</h3>{report?<>
  <p className="wb-muted">{report.actorName||'未登记执行者'} · 观察时间 {time(report.observedAt)}</p>
  <p className="wb-muted">最近成功 {time(report.lastSuccessAt)} · 下次运行 {time(report.nextRunAt)}</p>
  <p className="wb-muted">{report.reason}</p>
  {report.message&&<p className="wb-muted">{report.message}</p>}
  <details><summary>执行详情与产出</summary>
   <p className="wb-muted">{report.title||'维护报告'} · 上报状态 {labels[report.reportedStatus]||'状态未明'}{report.state?' · 调度状态 '+(labels[report.state]||'状态未明'):''}{report.captureMode==='historical'?' · 历史记录':''}</p>
   <p className="wb-muted">触发方式：{report.trigger||'未提供'} · 数据覆盖范围：{report.range||'未提供'}</p>
   <p className="wb-muted">最近尝试 {time(report.lastAttemptAt)} · 开始 {time(report.startedAt)} · 结束 {time(report.finishedAt)}</p>
   <p className="wb-muted">连续失败 {report.failureStreak??'未提供'} · 已重试 {report.retryCount??'未提供'}</p>
   {report.observedNextRunAt&&!report.nextRunAt&&<p className="wb-muted">上报时记录的计划 {time(report.observedNextRunAt)}；当前不作为有效执行计划。</p>}
   {report.invalidFields?.length>0&&<p className="wb-muted">需核对字段：{report.invalidFields.join('、')}</p>}
   <p className="wb-muted">产出摘要：{report.outputSummary||'未提供'}</p>
   {report.outputs?.length>0&&<div className="wb-actions">{report.outputs.map((output,index)=>{const target=outputPages[output.kind];return target?<button className="wb-button" title={output.id} key={output.kind+':'+output.id} onClick={()=>navigate(target[0],output.id)}>查看{target[1]} {index+1}</button>:null;})}</div>}
   <p className="wb-muted">报告记录 {report.taskId} · 数据库修订时间 {time(report.recordUpdatedAt)}。编辑时间不作为成功或心跳证据。</p>
   <button className="wb-button" onClick={()=>navigate('settings','agents')}>核对 Agent 接入</button>
  </details>
 </>:<p className="wb-muted">尚未收到维护者的实际运行报告。</p>}</div><Tag>{labels[role.status]||'状态未明'}</Tag></div>;
}
