'use client';
import {useEffect,useRef,useState} from 'react';
import {ArrowSquareOut,Check,Copy,Image as ImageIcon,Plus,UploadSimple} from '@phosphor-icons/react';
import {api,type PageProps,type WBRecord} from './api';
import {Empty,Field,Panel,Tag} from './UI';

export type SelectedAsset={id:string;url:string;name:string;mime:string};
const allowed=new Set(['image/png','image/jpeg','image/webp','image/gif']);
const mimeByExtension:Record<string,string>={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',webp:'image/webp',gif:'image/gif'};
const assetURL=(id:string)=>'/api/workbench/assets/'+encodeURIComponent(id);
const sizeLabel=(size:number)=>size>=1024*1024?(size/1024/1024).toFixed(2)+' MB':Math.ceil(size/1024)+' KB';
const cleanAlt=(name:string)=>name.replace(/[\[\]\\\r\n]/g,' ').trim();
export function AssetLibrary({store,refresh,notify,onSelect,selection}:PageProps&{onSelect?:(asset:SelectedAsset)=>void}){
  const [query,setQuery]=useState(''),[busy,setBusy]=useState(false),[progress,setProgress]=useState(''),[copied,setCopied]=useState('');
  const fileInput=useRef<HTMLInputElement>(null);
  const seenSelection=useRef('');
  useEffect(()=>{if(!selection||seenSelection.current===selection)return;const item=(store.assets||[]).find(row=>row.id===selection);if(item){seenSelection.current=selection;setQuery(String(item.data.name||item.data.filename||''));}},[selection,store.assets]);
  const assets=(store.assets||[]).filter(a=>allowed.has(String(a.data.mime))&&a.data.status!=='archived'&&String(a.data.name||a.data.filename||'').toLowerCase().includes(query.trim().toLowerCase()));
  async function upload(files:FileList|null){
    if(!files?.length||busy)return;setBusy(true);let saved=0;
    try{
      for(const file of Array.from(files)){
        const mime=file.type||mimeByExtension[file.name.split('.').at(-1)?.toLowerCase()||''];
        if(!allowed.has(mime))throw new Error('仅支持 PNG、JPEG、WebP、GIF 图片：'+file.name);
        if(file.size>10*1024*1024)throw new Error('图片超过10MB：'+file.name);
        setProgress('上传 '+(saved+1)+' / '+files.length+'：'+file.name);
        const response=await fetch('/api/workbench/assets',{method:'POST',headers:{'Content-Type':mime,'X-File-Name':encodeURIComponent(file.name)},body:file});
        const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||'图片上传失败');
        if(!result.item?.id)throw new Error('素材服务没有返回有效记录');saved++;
      }
      notify('已保存 '+saved+' 张原图');
    }catch(error){notify((saved?'已保存 '+saved+' 张；':'')+(error as Error).message);}
    finally{try{await refresh();}catch{notify('素材上传请求已结束，列表刷新失败，请稍后重试。');}setBusy(false);setProgress('');if(fileInput.current)fileInput.current.value='';}
  }
  async function copy(item:WBRecord){
    const reference='!['+cleanAlt(String(item.data.name||'图片'))+']('+assetURL(item.id)+')';
    try{await navigator.clipboard.writeText(reference);setCopied(item.id);notify('已复制素材 Markdown 引用');setTimeout(()=>setCopied(''),2200);}catch{notify('复制失败，请使用素材详情中的引用。');}
  }
  async function archive(item:WBRecord){
    if(!window.confirm('将这张图片移出素材库？原文件仍会保留，已有稿件的私有引用继续有效。'))return;
    setBusy(true);try{await api('assets/'+item.id+'?revision='+item.revision,{method:'DELETE'});await refresh();notify('素材已移出库，原图与已有引用保留');}catch(error){notify((error as Error).message);}finally{setBusy(false);}
  }
  function selected(item:WBRecord):SelectedAsset{return {id:item.id,url:assetURL(item.id),name:String(item.data.name||item.data.filename||'图片'),mime:String(item.data.mime)};}
  return <div className="wb-stack"><Panel title="私有素材库" action={<button className="primary" disabled={busy} onClick={()=>fileInput.current?.click()}><UploadSimple size={18}/>{busy?'上传中…':'上传图片'}</button>}><input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={e=>upload(e.target.files)}/><p className="wb-muted">原始图片保存在工作台服务器，单张最多10MB。支持 PNG、JPEG、WebP、GIF；发布时按目标平台转存并记录媒体标识。</p><Field label="查找素材"><input type="search" aria-label="查找素材" placeholder="按图片名称搜索" value={query} onChange={e=>setQuery(e.target.value)}/></Field>{progress&&<p role="status">{progress}</p>}
      {assets.length?<div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(210px,1fr))',gap:18,marginTop:20}}>{assets.map(item=><article key={item.id} className="wb-panel" style={{padding:14,display:'flex',flexDirection:'column',gap:12}}><a href={assetURL(item.id)} target="_blank" rel="noreferrer" title="打开原图" style={{display:'block',height:160,background:'#8881',borderRadius:8,overflow:'hidden'}}><img src={assetURL(item.id)} alt={String(item.data.alt||item.data.name||'素材图片')} loading="lazy" style={{display:'block',width:'100%',height:'100%',objectFit:'contain'}}/></a><h3 style={{overflowWrap:'anywhere'}}>{item.data.name||item.data.filename||'图片'}</h3><div className="wb-actions"><Tag>{String(item.data.mime).replace('image/','').toUpperCase()}</Tag><span className="wb-muted">{sizeLabel(Number(item.data.size)||0)} · {item.data.width} × {item.data.height}</span></div><div className="wb-actions">{onSelect&&<button className="primary" disabled={busy} onClick={()=>onSelect(selected(item))}><Plus size={17}/>选用图片</button>}<button className="wb-button" disabled={busy} onClick={()=>copy(item)}>{copied===item.id?<Check size={17}/>:<Copy size={17}/>}复制引用</button><a className="wb-button" href={assetURL(item.id)} target="_blank" rel="noreferrer"><ArrowSquareOut size={17}/>原图</a><button className="wb-button danger" disabled={busy} onClick={()=>archive(item)}>移出库</button></div><details><summary className="wb-muted">素材引用与平台记录</summary><code style={{fontSize:11,overflowWrap:'anywhere'}}>![{cleanAlt(String(item.data.name||'图片'))}]({assetURL(item.id)})</code><p className="wb-muted">原始素材 ID：{item.id}</p>{Object.keys(item.data.platformMedia||{}).length?<pre className="wb-pre">{JSON.stringify(item.data.platformMedia,null,2)}</pre>:<p className="wb-muted">尚未上传到目标平台</p>}</details></article>)}</div>:<Empty title={query?'没有匹配的图片':'先保存一张原图'}>{query?'换个名称搜索，或上传新的图片。':'点击上传图片，或在创作时从这里选择封面和正文图片。'}</Empty>}
    </Panel><p className="wb-muted"><ImageIcon size={17} style={{verticalAlign:'middle',marginRight:6}}/>素材链接需要工作台身份访问；移出库只归档记录，保留原图供已有稿件使用。</p></div>;
}
