'use client';
import {useRef,useState} from 'react';
import {api,type PageProps} from './api';
import {Empty,Field,Panel,Tag} from './UI';
import {buildConfirmedCaptureMetric,exactMetricValue,metricCaptureFingerprint,modelSupportsMetricImages,type MetricCaptureResponse,type MetricCaptureReview,type ReviewMetric} from '@/lib/workbench/metrics-capture-shared';
import './metrics-capture.css';

const text=(value:unknown)=>typeof value==='string'?value:'';
const blankReview=(accountId=''):MetricCaptureReview=>({accountId,asOf:'',period:'',periodFrom:'',periodTo:'',timezone:'',scope:'',associationKind:'account',associationId:'',contentUrl:'',contentTitle:'',note:'',metrics:[],confirmed:false});
const allowed=new Set(['image/png','image/jpeg','image/webp','image/gif']);
export function MetricCapture({store,refresh,notify,navigate,onClose,defaultAccountId=''}:PageProps&{onClose?:()=>void;defaultAccountId?:string}){
  const [assetId,setAssetId]=useState(''),[modelId,setModelId]=useState(''),[busy,setBusy]=useState(false),[stage,setStage]=useState(''),[error,setError]=useState('');
  const [result,setResult]=useState<MetricCaptureResponse|null>(null),[review,setReview]=useState<MetricCaptureReview>(()=>blankReview(defaultAccountId));
  const confirmedAt=useRef('');
  const accounts=store.accounts||[],models=(store.models||[]).filter(item=>item.data.enabled!==false&&modelSupportsMetricImages(item.data));
  const assets=(store.assets||[]).filter(item=>allowed.has(text(item.data.mime))&&Number(item.data.size)<=6*1024*1024&&Number(item.data.pages||1)===1&&item.data.status!=='archived');
  const asset=assets.find(item=>item.id===assetId),account=accounts.find(item=>item.id===review.accountId);
  const links=review.associationKind==='task'?(store.tasks||[]).filter(item=>item.data.type==='publish'&&(!item.data.accountId||item.data.accountId===review.accountId)):review.associationKind==='variant'?(store.variants||[]).filter(item=>!item.data.accountId||item.data.accountId===review.accountId):store.projects||[];
  function update(patch:Partial<MetricCaptureReview>){confirmedAt.current=patch.confirmed?new Date().toISOString():'';setReview(previous=>({...previous,...patch,confirmed:patch.confirmed??false}));}
  function editMetric(index:number,patch:Partial<ReviewMetric>){confirmedAt.current='';setReview(previous=>({...previous,confirmed:false,metrics:previous.metrics.map((row,i)=>i===index?{...row,...patch}:row)}));}
  async function upload(incoming:File|undefined){
    if(!incoming||busy)return;setError('');setBusy(true);setStage('正在保存截图原图…');
    try{
      if(!allowed.has(incoming.type)||incoming.size>6*1024*1024)throw new Error('请选择6MB以内的 PNG、JPEG、WebP 或单帧 GIF 截图。');
      const response=await fetch('/api/workbench/assets',{method:'POST',headers:{'Content-Type':incoming.type,'X-File-Name':encodeURIComponent(incoming.name)},body:incoming}),payload=await response.json().catch(()=>({}));
      if(!response.ok||!payload.item?.id)throw new Error(payload.error||'截图上传失败。');
      setAssetId(payload.item.id);setResult(null);await refresh();notify('截图原图已保存，选择图片模型后可生成待核对结果。');
    }catch(e){setError((e as Error).message);}finally{setBusy(false);setStage('');}
  }
  async function recognize(){
    if(!assetId||!modelId||busy)return;setBusy(true);setError('');setStage('所选图片模型正在识别，仅生成候选…');setResult(null);
    try{
      const response=await api('metric-capture',{method:'POST',body:JSON.stringify({assetId,modelId})}) as MetricCaptureResponse;
      if(response.schemaVersion!==1||!response.candidate||!response.evidence)throw new Error('识别服务没有返回可核对结果。');
      setResult(response);const candidate=response.candidate,selected=accounts.find(item=>item.id===review.accountId);
      setReview({...blankReview(review.accountId),asOf:candidate.asOf,period:candidate.period,periodFrom:candidate.periodFrom,periodTo:candidate.periodTo,timezone:text(selected?.data.timezone)||candidate.timezone,contentTitle:candidate.contentTitle,contentUrl:candidate.contentUrl,metrics:candidate.metrics.map(row=>({...row,included:row.precision!=='unknown'}))});
    }catch(e){setError((e as Error).message);}finally{setBusy(false);setStage('');}
  }
  async function confirm(event:React.FormEvent){
    event.preventDefault();if(!result||busy)return;setBusy(true);setError('');setStage('正在保存已核对快照…');
    try{
      const {data,fingerprint}=await buildConfirmedCaptureMetric(result,review,store,confirmedAt.current||new Date().toISOString());
      const existing=async()=>{
        const response=await api('records/metrics?q='+encodeURIComponent(fingerprint));
        for(const item of response.items||[])if(item.data.importFingerprint===fingerprint&&await metricCaptureFingerprint(item.data)===fingerprint)return item;
        return null;
      };
      let duplicate=await existing();
      if(!duplicate){try{await api('records/metrics',{method:'POST',headers:{'Idempotency-Key':'metric-capture:'+fingerprint},body:JSON.stringify({data})});}catch(error){duplicate=await existing().catch(()=>null);if(!duplicate)throw error;}}
      await refresh();notify(duplicate?'这份同源、同口径读数已有快照，未重复新增。':'截图指标已保存为未核实快照；需要精确比较时，可在更正界面逐项声明输入无损。');onClose?.();if(!onClose)setResult(null);
    }catch(e){setError((e as Error).message);}finally{setBusy(false);setStage('');}
  }
  return <div className="wb-stack wb-metric-capture"><Panel title="截图识别与人工核对" action={onClose?<button type="button" disabled={busy} onClick={onClose}>关闭</button>:undefined}>
    <p className="wb-muted">将所选截图原图发送到你明确选择的图片模型服务。识别只产生候选；核对账号、业务日期、统计口径与每个读数后才会入库。</p>
    <div className="wb-form-grid"><Field label="上传截图原图（最多6MB）"><input type="file" accept="image/png,image/jpeg,image/webp,image/gif" disabled={busy} onChange={event=>{upload(event.target.files?.[0]);event.target.value='';}}/></Field><Field label="或选用已有私有截图"><select value={assetId} disabled={busy} onChange={event=>{setAssetId(event.target.value);setResult(null);}}><option value="">选择已上传截图</option>{assets.map(item=><option key={item.id} value={item.id}>{text(item.data.name)||item.id}</option>)}</select></Field><Field label="明确选择支持图片输入的模型"><select value={modelId} disabled={busy} onChange={event=>{setModelId(event.target.value);setResult(null);}}><option value="">请选择模型，不会自动选择服务</option>{models.map(item=><option key={item.id} value={item.id}>{text(item.data.name)||text(item.data.model)}</option>)}</select></Field></div>
    {!models.length&&<div className="wb-notice"><p>尚无已启用且声明支持图片输入的模型。先配置真实模型及图片能力后才能识别。</p><button type="button" onClick={()=>navigate('settings')}>配置模型服务</button></div>}
    {asset&&<a className="wb-capture-image" href={'/api/workbench/assets/'+asset.id} target="_blank" rel="noreferrer"><img src={'/api/workbench/assets/'+asset.id} alt={text(asset.data.name)||'待核对截图'}/><span>打开私有原图核对</span></a>}
    <div className="wb-actions"><button type="button" className="primary" disabled={busy||!assetId||!modelId} onClick={recognize}>{busy?'处理中…':'使用所选模型识别'}</button>{stage&&<span role="status">{stage}</span>}</div>
    {error&&<p className="wb-alert danger" role="alert">{error}</p>}
  </Panel>
  {result&&<Panel title="待确认的数据快照" action={<Tag tone="pending">尚未入库</Tag>}><form className="wb-form" onSubmit={confirm}>
    <p className="wb-muted">截图提示：{result.candidate.platform||'平台未识别'} · {result.candidate.accountHint||'账号未识别'}。下方账号必须由你选择。采集时间 {new Date(result.evidence.capturedAt).toLocaleString('zh-CN')}，业务日期单独填写。</p>
    {result.candidate.warnings.map((warning,index)=><p className="wb-notice" key={index}>{warning}</p>)}
    <div className="wb-form-grid"><Field label="实际运营账号"><select required disabled={busy} value={review.accountId} onChange={event=>{const chosen=accounts.find(item=>item.id===event.target.value);update({accountId:event.target.value,timezone:text(chosen?.data.timezone)||review.timezone,associationId:''});}}><option value="">请选择真实账号</option>{accounts.map(item=><option key={item.id} value={item.id}>{text(item.data.name)||text(item.data.handle)||item.id} · {text(item.data.platform)}</option>)}</select></Field><Field label="业务日期"><input type="date" required disabled={busy} value={review.asOf} onChange={event=>update({asOf:event.target.value})}/></Field><Field label="平台时区"><input required maxLength={80} disabled={busy} value={review.timezone} onChange={event=>update({timezone:event.target.value})} placeholder="Asia/Shanghai"/></Field><Field label="统计周期"><input required maxLength={200} disabled={busy} value={review.period} onChange={event=>update({period:event.target.value})} placeholder="观测时点／过去7天／固定日期范围"/></Field><Field label="周期开始（可选）"><input type="date" disabled={busy} value={review.periodFrom} onChange={event=>update({periodFrom:event.target.value})}/></Field><Field label="周期结束（可选）"><input type="date" disabled={busy} value={review.periodTo} onChange={event=>update({periodTo:event.target.value})}/></Field></div>
    <div className="wb-form-grid"><Field label="共同统计口径（单项留空时使用）"><input maxLength={300} disabled={busy} value={review.scope} onChange={event=>update({scope:event.target.value})} placeholder="例如：全站／认证视图／合格Home Timeline"/></Field><Field label="快照关联"><select disabled={busy} value={review.associationKind} onChange={event=>update({associationKind:event.target.value as MetricCaptureReview['associationKind'],associationId:''})}><option value="account">账号快照，不关联单条内容</option><option value="task">关联发布任务</option><option value="variant">关联平台稿</option><option value="project">关联创作项目</option><option value="external">关联外部单条内容链接</option></select></Field>{['task','variant','project'].includes(review.associationKind)&&<Field label="选择具体内容关联"><select required disabled={busy} value={review.associationId} onChange={event=>update({associationId:event.target.value})}><option value="">选择真实记录</option>{links.map(item=><option key={item.id} value={item.id}>{text(item.data.title)||item.id}{item.data.status?' · '+item.data.status:''}</option>)}</select></Field>}{review.associationKind!=='account'&&<Field label="内容标题（便于追溯）"><input maxLength={500} disabled={busy} value={review.contentTitle} onChange={event=>update({contentTitle:event.target.value})}/></Field>}{review.associationKind==='external'&&<Field label="单条内容的实际链接"><input type="url" required maxLength={2000} disabled={busy} value={review.contentUrl} onChange={event=>update({contentUrl:event.target.value})}/></Field>}</div>
    <p className="wb-muted">每项指标都可修正或排除。24.6K 等读数保留近似文本；空缺保持未知。账号总粉丝等指标即使关联稿件，也不会被当作文章表现。</p>
    <div className="wb-capture-metrics">{review.metrics.map((row,index)=><article className={'wb-capture-metric '+(!row.included?'excluded':'')} key={index}><label className="wb-capture-include"><input type="checkbox" disabled={busy} checked={row.included} onChange={event=>editMetric(index,{included:event.target.checked})}/><strong>保存此指标</strong><span>{row.label}</span></label><div className="wb-form-grid"><Field label="指标字段名"><input disabled={busy} maxLength={64} value={row.key} onChange={event=>editMetric(index,{key:event.target.value})}/></Field><Field label="显示名称"><input disabled={busy} maxLength={120} value={row.label} onChange={event=>editMetric(index,{label:event.target.value})}/></Field><Field label="截图实际显示值"><input disabled={busy} maxLength={150} value={row.rawValue} onChange={event=>editMetric(index,{rawValue:event.target.value})} placeholder="未知则留空，零请填0"/></Field><Field label="读数精度"><select disabled={busy} value={row.precision} onChange={event=>editMetric(index,{precision:event.target.value as ReviewMetric['precision']})}><option value="exact">精确完整数值</option><option value="approximate">近似显示值</option><option value="unknown">未知／无法辨认</option></select></Field><Field label="指标归属"><select disabled={busy} value={row.level} onChange={event=>editMetric(index,{level:event.target.value as ReviewMetric['level']})}><option value="unknown">请人工确认归属</option><option value="account">账号总体</option><option value="content">当前单条内容／项目</option></select></Field><Field label="单项统计口径"><input disabled={busy} maxLength={300} value={row.scope} onChange={event=>editMetric(index,{scope:event.target.value})} placeholder="留空使用共同口径"/></Field><Field label="单项周期"><input disabled={busy} maxLength={200} value={row.period} onChange={event=>editMetric(index,{period:event.target.value})} placeholder="留空使用快照周期"/></Field><Field label="单位"><input disabled={busy} maxLength={80} value={row.unit} onChange={event=>editMetric(index,{unit:event.target.value})} placeholder="次／人／%／CNY…"/></Field></div><Field label="核对备注"><input disabled={busy} maxLength={800} value={row.notes} onChange={event=>editMetric(index,{notes:event.target.value})}/></Field><p className="wb-muted">规范值：{row.precision==='exact'?(exactMetricValue(row.rawValue)===null?'需填写完整数值':String(exactMetricValue(row.rawValue))):row.precision==='approximate'?row.rawValue||'需填写原始显示值':'未知，不当作0'}</p></article>)}</div>
    {!review.metrics.length&&<Empty title="没有可用识别指标">可以缩小截图重试，或依据原图手工补入待核对字段。</Empty>}
    <button type="button" disabled={busy||review.metrics.length>=80} onClick={()=>update({metrics:[...review.metrics,{key:'metric'+(review.metrics.length+1),label:'',rawValue:'',value:null,precision:'unknown',level:'unknown',scope:'',period:'',unit:'',notes:'',needsReview:true,included:true}]})}>补充原图中的指标</button>
    <Field label="来源与更正备注"><textarea rows={3} maxLength={4000} disabled={busy} value={review.note} onChange={event=>update({note:event.target.value})}/></Field>
    <details><summary>识别原始记录与来源凭据</summary><p className="wb-muted">模型 {result.evidence.model} · 原图 {result.evidence.assetId} · 原图校验 {result.evidence.assetSha256}</p><pre className="wb-pre">{result.evidence.rawSource}</pre></details>
    <label className="wb-capture-confirm"><input type="checkbox" disabled={busy} checked={review.confirmed} onChange={event=>update({confirmed:event.target.checked})}/><span>我已对照原图核对账号、业务日期、周期、时区、关联内容及所有选中指标的数值、精度和口径。</span></label>
    <button className="primary" type="submit" disabled={busy||!review.confirmed||!account}>{busy?'正在保存…':'确认并保存真实指标快照'}</button>
  </form></Panel>}
  </div>;
}
