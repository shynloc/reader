'use client';
import React,{useMemo,useState} from 'react';
import {formatPlatform,platforms,type FormatIssue} from '@/lib/platform-format';
import {safeDisplayPreview} from '@/lib/workbench/safe-display-preview';
import {publicationPlatform} from '@/lib/workbench/publication-platform';
import {wechatThemes} from '@/lib/wechat-themes';
import type {WBRecord} from './api';
import {XRenderPanel} from './XRenderPanel';
import './platform-compare.css';
import './single-publish-preview.css';

const text=(value:unknown)=>typeof value==='string'?value:'';
const assetId='asset-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
function imageSource(value:string){
 const reference=value.trim(),match=new RegExp(`^(?:asset:)?(${assetId})$`,'i').exec(reference);
 if(match)return '/api/workbench/assets/'+match[1];
 if(new RegExp(`^/api/workbench/assets/${assetId}$`,'i').test(reference))return reference;
 try{const url=new URL(reference);return ['http:','https:'].includes(url.protocol)?url.href:'';}catch{return '';}
}

/** Displays the selected saved variant; creating a task freezes it separately. */
export function SinglePublishPreview({variant}:{variant:WBRecord}){
 const d=variant.data,platform=publicationPlatform(d.platform),title=text(d.title),body=text(d.body),theme=text(d.theme)||'editorial',summary=text(d.summary),cover=text(d.cover)||text(d.thumb_media_id),attachments=Array.isArray(d.mediaAssets)?d.mediaAssets.filter((item:unknown):item is string=>typeof item==='string'):[];
 const [imageError,setImageError]=useState(false),[coverError,setCoverError]=useState(false);
 const formatted=useMemo(()=>{try{
  const result=formatPlatform({title,body,platform,theme,typography:d.typography,cover,summary});
  const display=safeDisplayPreview(result.html,body,platform);
  return {...result,html:display.html,issues:display.error?[...result.issues,{severity:'error' as const,message:display.error}]:result.issues};
 }catch(error){return {html:'',issues:[{severity:'error',message:error instanceof Error?error.message:'无法生成预览。'}] as FormatIssue[]};}},[title,body,platform,theme,d.typography,cover,summary]);
 const coverURL=imageSource(cover),showCover=['wechat','x_article','wordpress'].includes(platform),showSummary=['wechat','wordpress'].includes(platform);
 return <div className="wb-single-publish-preview" aria-label="已保存平台稿预览" key={variant.id+':'+variant.revision}>
  <div className="wb-single-publish-meta"><div><h3>{title||'未命名稿件'}</h3><p className="wb-muted">{platforms.find(item=>item.id===platform)?.name||platform||'未知平台'} · 已保存修订 {variant.revision}</p></div><span className="wb-single-publish-label">CURRENT / SAVED</span></div>
  <p className="wb-muted">工作台按所选平台格式生成完整预览，实际排版和图片处理以平台为准。创建任务时会冻结此已保存修订。</p>
  {platform==='wechat'&&<p className="wb-muted">公众号排版：{wechatThemes.find(item=>item.id===theme)?.label||`未知模板（${theme}）`}</p>}
  {showCover&&<section className="wb-compare-publication" aria-label="封面和摘要"><div className="wb-compare-cover"><strong>封面</strong>{!cover?<p>未设置</p>:!coverURL?<p>素材标识：{cover}（无法在此预览）</p>:coverError?<p role="status">封面无法显示，请检查素材地址或权限。</p>:<img key={coverURL} src={coverURL} alt="稿件封面" loading="lazy" onError={()=>setCoverError(true)}/>}</div>{showSummary&&<div className="wb-compare-summary"><strong>摘要</strong><p>{summary||'未设置'}</p></div>}</section>}
  {platform==='x_article'&&<p className="wb-muted">X 长文正文为近似预览，代码与表格派生图片在下方另行核对。</p>}
  <div className="wb-compare-paper wb-single-publish-paper" tabIndex={0} aria-label="完整正文预览" onErrorCapture={event=>{if((event.target as HTMLElement).tagName==='IMG')setImageError(true);}}>{formatted.html?<div className="wb-compare-content" dangerouslySetInnerHTML={{__html:formatted.html}}/>:<p>{body.trim()?'无法生成正文预览，请检查下方提示及正文源文本。':'正文为空。'}</p>}{['x_post','x_thread'].includes(platform)&&attachments.length>0&&<div className="wb-compare-attachments">{attachments.map((source,index)=>{const url=imageSource(source);return url?<img key={index} src={url} alt={`附件 ${index+1}`} loading="lazy"/>:<p key={index}>附件 {index+1} 无法在此预览：{source}</p>;})}</div>}</div>
  {imageError&&<p className="wb-muted" role="status">部分图片无法显示，请检查图片地址或素材权限。</p>}
  {platform==='x_article'&&<XRenderPanel body={body} value={d.xRender} disabled busy={false} onGenerate={()=>{}} readOnly/>}
  {formatted.issues.length?<div className="wb-compare-issues"><strong>兼容提示 · {formatted.issues.length}</strong><ul>{formatted.issues.map((issue,index)=><li key={index} className={'is-'+issue.severity}>{issue.message}{issue.line?`（第 ${issue.line} 行）`:''}</li>)}</ul></div>:<p className="wb-compare-clear">格式检查通过 · 平台结果仍需实际核验</p>}
  <details><summary>查看完整正文源文本</summary><pre className="wb-pre">{body}</pre></details>
 </div>;
}
