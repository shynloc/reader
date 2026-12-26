'use client';
import React,{useEffect,useMemo,useState} from 'react';
import {formatPlatform,platforms,type FormatIssue} from '@/lib/platform-format';
import {safeDisplayPreview} from '@/lib/workbench/safe-display-preview';
import {accountDisplayName} from '@/lib/workbench/account-label';
import {publicationPlatform} from '@/lib/workbench/publication-platform';
import type {WechatTypography} from '@/lib/wechat-typography';
import type {ScanCoverage} from '@/lib/workbench/record-scan';
import type {WBRecord} from './api';
import {XRenderPanel} from './XRenderPanel';
import './platform-compare.css';

type Draft={id:string;title:string;body:string;platform:string;theme:string;typography?:WechatTypography;typographyError?:string;cover:string;summary:string;mediaAssets:string[];dirty:boolean;accountId?:string;revision?:number;xRender?:unknown};
type Props={items:WBRecord[];accounts:WBRecord[];current:Draft|null;coverage?:ScanCoverage;onClose:()=>void};
const text=(value:unknown)=>typeof value==='string'?value:'';
const platformName=(value:unknown)=>{const platform=publicationPlatform(value);return platforms.find(item=>item.id===platform)?.name||text(value)||'未知平台';};
const assetId='asset-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
function coverSource(value:string){
  const reference=value.trim(),match=new RegExp(`^(?:asset:)?(${assetId})$`,'i').exec(reference);
  if(match)return '/api/workbench/assets/'+match[1];
  if(new RegExp(`^/api/workbench/assets/${assetId}$`,'i').test(reference))return reference;
  try{const url=new URL(reference);return ['http:','https:'].includes(url.protocol)?reference:'';}catch{return '';}
}

function snapshot(item:WBRecord,current:Draft|null){
  const data=item.data;
  const fallback=text(data.thumb_media_id);
  if(current?.id===item.id)return {...current,cover:current.cover||fallback,coverFallback:!current.cover&&!!fallback,revision:current.revision??item.revision};
  const cover=text(data.cover);
  return {id:item.id,title:text(data.title),body:text(data.body),platform:text(data.platform),theme:text(data.theme)||'editorial',typography:data.typography,cover:cover||fallback,coverFallback:!cover&&!!fallback,summary:text(data.summary),mediaAssets:Array.isArray(data.mediaAssets)?data.mediaAssets.filter((item:unknown)=>typeof item==='string'):[],accountId:text(data.accountId),revision:item.revision,dirty:false,xRender:data.xRender};
}

export function PlatformCompare({items,accounts,current,coverage,onClose}:Props){
  const initialLeft=current&&items.some(item=>item.id===current.id)?current.id:items[0]?.id||'';
  const [left,setLeft]=useState(initialLeft),[right,setRight]=useState(items.find(item=>item.id!==initialLeft)?.id||'');
  const selected=(id:string)=>items.find(item=>item.id===id);
  return <section className="wb-platform-compare" aria-label="多平台对比">
    <div className="wb-compare-intro"><div><span className="wb-compare-eyebrow">SIDE BY SIDE</span><p>并排查看当前项目的平台稿。当前编辑稿会显示本地内容；其他稿件显示已保存版本。</p></div><button type="button" className="wb-text-button" onClick={onClose}>返回编辑</button></div>
    {(coverage?.changed||coverage?.hasMore)&&<p className="wb-alert" role="status">{coverage.changed?'平台稿列表在加载期间发生变化，请刷新后核对。':'平台稿列表尚未完整载入，部分稿件可能未显示。'}</p>}
    <div className="wb-compare-columns">
      <CompareColumn side="左侧" marker="A" id={left} setId={setLeft} items={items} item={selected(left)} accounts={accounts} current={current}/>
      <CompareColumn side="右侧" marker="B" id={right} setId={setRight} items={items} item={selected(right)} accounts={accounts} current={current}/>
    </div>
  </section>;
}

function CompareColumn({side,marker,id,setId,items,item,accounts,current}:{side:'左侧'|'右侧';marker:string;id:string;setId:(id:string)=>void;items:WBRecord[];item?:WBRecord;accounts:WBRecord[];current:Draft|null}){
  const draft=item?snapshot(item,current):null,platform=publicationPlatform(draft?.platform);
  const [imageError,setImageError]=useState(false),[coverError,setCoverError]=useState(false);
  useEffect(()=>{setImageError(false);},[draft?.id,draft?.body,draft?.mediaAssets.join('|'),draft?.xRender]);
  useEffect(()=>{setCoverError(false);},[draft?.id,draft?.cover]);
  const formatted=useMemo(()=>{
    if(!draft)return null;
    if('typographyError' in draft&&draft.typographyError)return {html:'',issues:[{severity:'error',message:draft.typographyError}] as FormatIssue[]};
    try{const result=formatPlatform({title:draft.title,body:draft.body,platform,theme:draft.theme,typography:draft.typography,cover:draft.cover,summary:draft.summary});const display=safeDisplayPreview(result.html,draft.body,platform);return {...result,html:display.html,issues:display.error?[...result.issues,{severity:'error' as const,message:display.error}]:result.issues};}
    catch(error){return {html:'',issues:[{severity:'error',message:error instanceof Error?error.message:'无法生成预览。'}] as FormatIssue[]};}
  },[draft?.id,draft?.title,draft?.body,platform,draft?.theme,draft?.typography,draft&&'typographyError' in draft?draft.typographyError:undefined,draft?.cover,draft?.summary]);
  const newer=!!(item&&draft&&current?.id===item.id&&typeof draft.revision==='number'&&item.revision>draft.revision);
  const account=draft?.accountId?accounts.find(item=>item.id===draft.accountId):undefined;
  const accountLabel=draft?.accountId?(account?accountDisplayName(account.data):'目标账号未载入或不可用'):'未选择目标账号';
  const cover=draft?.cover.trim()||'',coverURL=coverSource(cover),showCover=['wechat','wordpress','x_article'].includes(platform),showSummary=['wechat','wordpress'].includes(platform);
  return <article className="wb-compare-column" aria-label={side+'预览'}>
    <header className="wb-compare-column-head"><div className="wb-compare-index" aria-hidden="true">{marker}</div><label><span>{side}稿件</span><select aria-label={side+'稿件'} value={item?id:''} onChange={event=>setId(event.target.value)}><option value="">选择平台稿</option>{items.map(option=>{const local=current?.id===option.id?current:null;return <option key={option.id} value={option.id}>{platformName(local?.platform||option.data.platform)} · {(local?local.title:text(option.data.title))||'未命名'} · 修订 {local?.revision??option.revision}{local?.dirty?'（未保存）':''}</option>;})}</select></label></header>
    {!draft?<div className="wb-compare-empty">选择一份平台稿开始对比。{items.length<2&&' 当前项目还没有第二份平台稿。'}</div>:<>
      <div className="wb-compare-meta"><div><strong>{platformName(platform)}</strong><span>{accountLabel}</span></div><span className={'wb-compare-state '+(draft.dirty?'is-dirty':'')}>{draft.dirty?'未保存':'已保存'} · 修订 {draft.revision}</span></div>
      {newer&&<p className="wb-compare-note" role="status">服务器已载入修订 {item!.revision}，当前编辑器仍显示修订 {draft.revision}；保存前请核对版本。</p>}
      {showCover&&<section className="wb-compare-publication" aria-label={side+'封面和摘要'}><div className="wb-compare-cover"><strong>封面</strong>{draft.coverFallback&&<p>沿用历史封面素材</p>}{!cover?<p>未设置</p>:!coverURL?<p>素材 ID：<span>{cover}</span>（无法在此预览）</p>:coverError?<p role="status">封面无法显示，请检查图片地址或素材权限。</p>:<img src={coverURL} alt={side+'稿件封面'} onError={()=>setCoverError(true)} loading="lazy"/>}</div>{showSummary&&<div className="wb-compare-summary"><strong>摘要</strong><p>{draft.summary||'未设置'}</p></div>}</section>}
      {(platform==='x_post'||platform==='x_thread')&&draft.mediaAssets.length>0&&<p className="wb-compare-note">帖文附件 · {draft.mediaAssets.length} 张</p>}
      {platform==='x_article'&&<p className="wb-compare-note">长文正文以 Markdown 近似预览；已关联的代码与表格图片显示在下方，请在编辑器核对。实际 X 排版以平台为准。</p>}
      <div className="wb-compare-paper" tabIndex={0} aria-label={side+'正文'} onErrorCapture={event=>{if((event.target as HTMLElement).tagName==='IMG')setImageError(true);}}>
        {draft.title&&<h3>{draft.title}</h3>}
        {formatted?.html?<div className="wb-compare-content" dangerouslySetInnerHTML={{__html:formatted.html}}/>:<p className="wb-compare-no-content">{draft.body.trim()?'无法显示该稿预览，请检查下方提示。':'正文为空。'}</p>}
        {(platform==='x_post'||platform==='x_thread')&&draft.mediaAssets.length>0&&<div className="wb-compare-attachments">{draft.mediaAssets.map((source,index)=><img key={source+index} src={source} alt={`附件 ${index+1}`} loading="lazy"/>)}</div>}
      </div>
      {imageError&&<p className="wb-compare-note" role="status">部分图片无法显示，请在编辑器中检查图片地址或素材权限。</p>}
      {platform==='x_article'&&<div className="wb-compare-derived" onErrorCapture={event=>{if((event.target as HTMLElement).tagName==='IMG')setImageError(true);}}><XRenderPanel body={draft.body} value={draft.xRender} disabled={true} busy={false} onGenerate={()=>{}} readOnly/></div>}
      {formatted?.issues.length?<div className="wb-compare-issues"><strong>兼容提示 · {formatted.issues.length}</strong><ul>{formatted.issues.map((issue,index)=><li key={index} className={'is-'+issue.severity}>{issue.message}{issue.line?`（第 ${issue.line} 行）`:''}</li>)}</ul></div>:<p className="wb-compare-clear">格式检查通过 · 平台结果仍需实际核验</p>}
    </>}
  </article>;
}
