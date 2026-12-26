'use client';
import type {RecordData} from './api';

const text=(value:unknown)=>typeof value==='string'?value:'';
const display=(value:unknown):string=>value===undefined?'未记录':value===null?'未知（null）':typeof value==='string'?value:JSON.stringify(value);
export function AnalysisEvidence({data,navigate}:{data:RecordData;navigate:(page:string,id?:string)=>void}){
  const snapshot=data.analysisSnapshot,analysisId=text(data.analysisId||snapshot?.analysis?.id);if(!analysisId)return null;
  const source=snapshot?.analysis,original=source?.data,metrics=Array.isArray(snapshot?.metrics)?snapshot.metrics.filter((item:unknown)=>item&&typeof item==='object'&&!Array.isArray(item)):[],basis=snapshot?.metricsEvidence;
  return <section className="wb-stack wb-analysis-evidence" aria-label="分析行动的已保存依据">
    <div className="wb-actions"><button type="button" className="wb-button" onClick={()=>navigate('analytics',analysisId)}>定位原分析</button><span className="wb-muted">原分析可能已有新修订；下方保存依据不会随它更新。</span></div>
    <details><summary>查看已保存的分析与指标依据</summary>{original?<div className="wb-stack">
      <p><strong>{text(original.title)||'原分析'}</strong><br/>保存的分析修订 {display(source.revision)} · 原来源日期 {text(original.sourceDate||original.asOf||original.observedAt||original.observedOn)||'未记录'}</p>
      <p className="wb-muted">行动理由：{text(data.analysisReason)||'未单独记录'}</p>
      <h4>原分析正文（当时的判断）</h4><pre className="wb-pre">{display(original.body)}</pre>
      <p className={basis==='analysis-input'?'wb-muted':'wb-alert'}>{basis==='analysis-input'?'以下是分析记录自报的输入快照，未经独立验证；修订、口径与精度按保存内容展示。':basis==='not-linked'?'原分析未逐条关联指标；这里不补取今天的数据，也不把旧分析当作当前平台事实。':'原分析未记录当时指标版本；以下是创建此行动时的关联记录快照，不能冒称原历史输入。'}</p>
      {original.metricEvidence?.modelContextTruncated===true&&<p className="wb-alert">原模型上下文曾裁剪；保存的请求输入候选不等于每条都进入了模型，不能推断被省略部分。</p>}
      {metrics.length>0&&<div className="wb-table-wrap"><table><thead><tr><th>保存的指标版本</th><th>来源与时间</th><th>统计口径与精度</th><th>原始显示值</th></tr></thead><tbody>{metrics.map((metric:any,index:number)=><tr key={text(metric.id)||index}><td>{display(metric.id)}<br/>修订 {display(metric.revision)}</td><td>{display(metric.data?.source)}<br/>{display(metric.data?.asOf||metric.data?.sourceDate||metric.data?.observedAt||metric.data?.observedOn)}</td><td>{display(metric.data?.period)} · {display(metric.data?.scope)}<br/>{display(metric.data?.precisionNote)}<br/>指标精度 {display(metric.data?.metricPrecision)}<br/>指标口径 {display(metric.data?.metricScopes)}{metric.data?.inputPrecisionSnapshot&&<><br/>输入状态（分析记录自报、未经独立验证，非当前验签；不认证平台事实）：<pre className="wb-pre">{display(metric.data.inputPrecisionSnapshot)}</pre></>}</td><td><pre className="wb-pre">{display(metric.data?.values??metric.data?.metrics)}</pre></td></tr>)}</tbody></table></div>}
    </div>:<p className="wb-alert">这条旧记录没有保存完整分析依据；可定位原分析，但不能用它的当前内容冒充创建时快照。</p>}</details>
  </section>;
}
