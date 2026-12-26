'use client';
import {startTransition,useEffect,useState} from 'react';
import {createOutlineClient} from '@/lib/workbench/creation-outline-client';
import type {OutlineEntry} from '@/lib/workbench/creation-outline';

type Client={request:(source:string)=>Promise<OutlineEntry[]>;dispose:()=>void};
type Props={body:string;onNavigate:(from:number,to:number,expectedSource:string)=>void;createClient?:()=>Client};

function OutlineContents({body,onNavigate,createClient}:{body:string;onNavigate:Props['onNavigate'];createClient:NonNullable<Props['createClient']>}){
  const [result,setResult]=useState<{source:string;headings:OutlineEntry[];failed:boolean}|null>(null);
  useEffect(()=>{
    let active=true,client:Client|undefined;
    const timer=setTimeout(()=>{
      try{
        client=createClient();
        client.request(body).then(headings=>{if(active)startTransition(()=>setResult({source:body,headings,failed:false}));},()=>{if(active)startTransition(()=>setResult({source:body,headings:[],failed:true}));});
      }catch{if(active)startTransition(()=>setResult({source:body,headings:[],failed:true}));}
    },300);
    return()=>{active=false;clearTimeout(timer);client?.dispose();};
  },[body,createClient]);
  const headings=result?.headings;
  const pending=result?.source!==body;
  return <nav aria-label="文章大纲" aria-busy={pending}>
    {pending&&<p role="status">正在更新大纲…</p>}
    {!pending&&result?.failed&&<p role="alert">大纲暂时无法解析，仍可继续编辑正文。</p>}
    {headings?.length?<ol>{headings.map(heading=><li key={heading.from} style={{paddingInlineStart:`${(heading.level-1)*12}px`}}><button type="button" disabled={pending} onClick={()=>onNavigate(heading.from,heading.to,result!.source)}><span className="wb-outline-level">H{heading.level}</span><span className="wb-outline-label">{heading.label||'未命名标题'}</span><small>第 {heading.line} 行</small></button></li>)}</ol>:!pending&&!result?.failed&&<p>正文中的标题会显示在这里。</p>}
  </nav>;
}

export function DocumentOutline({body,onNavigate,createClient=createOutlineClient}:Props){
  const [open,setOpen]=useState(false);
  return <details className="wb-document-outline" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><span>文章大纲</span><small>定位正文标题</small></summary>
    {open&&<OutlineContents body={body} onNavigate={onNavigate} createClient={createClient}/>}
  </details>;
}
