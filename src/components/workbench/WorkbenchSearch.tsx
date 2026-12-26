'use client';
import {useEffect,useRef,useState} from 'react';
import {ArrowRight,MagnifyingGlass} from '@phosphor-icons/react';
import {api,type WBRecord} from './api';
import {Empty,Panel,Tag} from './UI';
import {recordDestination} from '@/lib/workbench/navigation';

const labels:Record<string,string>={articles:'阅读素材',topics:'选题',projects:'创作项目',variants:'平台版本',tasks:'任务',metrics:'指标快照',analyses:'数据分析',accounts:'账号',connectors:'发布连接器',models:'模型',search:'搜索服务',sources:'RSS 来源',assets:'私有素材',formatPresets:'公众号排版预设'};
const text=(value:unknown)=>typeof value==='string'?value:'';
const excerpt=(item:WBRecord)=>{const fields=['summary','angle','notes','description','body','content','source','url'];const value=fields.map(key=>text(item.data[key])).find(Boolean)||text(item.data.asOf)||text(item.data.sourceDate);return value.replace(/\s+/g,' ').slice(0,240);};
type Result={items:WBRecord[];total:number;nextOffset:number|null};
const validResult=(value:any):value is Result=>value&&Array.isArray(value.items)&&Number.isSafeInteger(value.total)&&value.total>=0&&(value.nextOffset===null||Number.isSafeInteger(value.nextOffset)&&value.nextOffset>=0)&&value.items.every((item:any)=>item&&typeof item.id==='string'&&typeof item.kind==='string'&&item.data&&typeof item.data==='object'&&!Array.isArray(item.data)&&Number.isInteger(item.revision));
export function WorkbenchSearch({query,onOpen}:{query:string;onOpen:(record:WBRecord)=>void}){
  const [kind,setKind]=useState(''),[offset,setOffset]=useState(0),[result,setResult]=useState<Result|null>(null),[loading,setLoading]=useState(false),[error,setError]=useState(''),[reload,setReload]=useState(0),[settled,setSettled]=useState('');
  const request=useRef(0),search=query.trim(),pageSize=30;
  useEffect(()=>{setOffset(0);},[search,kind]);
  useEffect(()=>{
    const id=++request.current,controller=new AbortController();setResult(null);setError('');
    if(!search){setLoading(false);setSettled('');return()=>controller.abort();}
    if(search.length>200){setLoading(false);setSettled(search);setError('搜索词最多200字。');return()=>controller.abort();}
    setLoading(true);const timer=setTimeout(async()=>{
      try{const params=new URLSearchParams({q:search,limit:String(pageSize),offset:String(offset)});if(kind)params.set('kind',kind);const body=await api('search-records?'+params,{signal:controller.signal});if(!validResult(body))throw new Error('搜索服务返回了无法识别的记录包。');if(id===request.current&&!controller.signal.aborted){setResult(body);setSettled(search);}}
      catch(cause){if(id===request.current&&!controller.signal.aborted){setError(cause instanceof Error?cause.message:'搜索未完成，请重试。');setSettled(search);}}
      finally{if(id===request.current&&!controller.signal.aborted)setLoading(false);}
    },280);
    return()=>{clearTimeout(timer);controller.abort();};
  },[search,kind,offset,reload]);
  function open(item:WBRecord){try{recordDestination(item);onOpen(item);}catch(cause){setError(cause instanceof Error?cause.message:'无法定位这条记录。');}}
  return <Panel title="工作台搜索" action={<select aria-label="筛选搜索记录类型" value={kind} onChange={event=>setKind(event.target.value)}><option value="">全部可读类型</option>{Object.entries(labels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select>}><p className="wb-muted">查询数据库中的可读业务记录，独立于页面已载入范围。支持标题、正文、来源及保存的业务字段值；密钥内容不参与搜索。已移除记录不会出现在结果中，暂存内容会单独标记。</p>{loading&&<p className="wb-muted" role="status"><MagnifyingGlass size={17}/> 正在搜索“{search}”…</p>}{error&&<div className="wb-alert" role="alert">{error}<button disabled={loading} onClick={()=>setReload(value=>value+1)}>重试搜索</button></div>}{!search?<Empty title="输入关键词搜索工作台"/>:result&&settled===search?<><p className="wb-muted" role="status">共 {result.total} 条匹配{result.total?` · 当前 ${offset+1}—${offset+result.items.length}`:''}</p>{result.items.length?result.items.map(item=>{const archived=item.data.status==='archived',known=!!labels[item.kind]&&item.kind!=='formatPresets';return <button key={item.id} className="wb-search-result" disabled={!known} onClick={()=>open(item)}><div style={{flex:1,minWidth:0}}><div className="wb-actions"><Tag>{labels[item.kind]||'未知记录类型'}</Tag>{archived&&<Tag>暂存内容</Tag>}<strong>{text(item.data.title)||text(item.data.name)||text(item.data.asOf)||item.id}</strong></div>{excerpt(item)&&<p className="wb-muted">{excerpt(item)}</p>}<small className="wb-muted">修订 {item.revision} · {item.data.sourceDate?'来源日期 '+String(item.data.sourceDate)+' · ':''}记录 {item.id}{!known?(item.kind==='formatPresets'?' · 在创作中心的公众号稿管理':' · 当前版本暂不支持定位'):''}</small></div>{known&&<ArrowRight size={18}/>}</button>}):<Empty title={result.total?'此页已超出当前结果范围':'没有匹配的业务记录'}>{result.total?'返回上一页，或调整筛选。':'尝试其他关键词或类型。只展示当前身份具有读取权限的记录。'}</Empty>}<div className="wb-actions" style={{marginTop:20}}><button className="wb-button" disabled={loading||offset===0} onClick={()=>setOffset(value=>Math.max(0,value-pageSize))}>上一页</button><span className="wb-muted">第 {Math.floor(offset/pageSize)+1} 页</span><button className="wb-button" disabled={loading||result.nextOffset===null} onClick={()=>{if(result.nextOffset!==null)setOffset(result.nextOffset);}}>下一页</button></div></>:!loading&&!error&&<Empty title="等待搜索结果"/>}</Panel>;
}
