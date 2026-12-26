import { marked } from 'marked';
import DOMPurify from 'isomorphic-dompurify';
import twitter from 'twitter-text';
import { convert } from './vendor/x-editor/convert';
import { materializeXRequest, validateConversion } from './vendor/x-editor/validate';
import type { Article, Conversion } from './vendor/x-editor/types';
import {normalizeWechatTypography,resolveWechatTypography,wechatFontPresets,WechatTypographyError} from './wechat-typography';
import {isInspiredWechatTheme,isWechatTheme} from './wechat-themes';
import {hasPostImages,hasPostMarkdown} from './workbench/x-post-conversion';

export const platforms = [
  { id:'wechat', name:'微信公众号', description:'段落排版、封面、摘要与内联 HTML' },
  { id:'x_post', name:'X 普通帖', description:'单帖与平台加权字符计数' },
  { id:'x_thread', name:'X 串帖', description:'使用单独一行 --- 划分帖子，逐帖检查' },
  { id:'x_article', name:'X 长文章', description:'Markdown 转 X 结构及兼容性诊断' },
  { id:'wordpress', name:'WordPress / 博客', description:'HTML 正文、分类标签、摘要与链接标识' },
  { id:'manual', name:'其他平台', description:'小红书、抖音等文案与素材导出，人工发布回填' },
] as const;
export type Platform = typeof platforms[number]['id'];
export type FormatIssue = { severity:'error'|'warning'|'info'; message:string; line?:number; code?:string };
export type FormatResult = { html:string; plain:string; issues:FormatIssue[]; count:number; posts?:{text:string;weightedLength:number;valid:boolean}[]; conversion?:Conversion; request?:unknown };
/** Existing WordPress taxonomy accepts positive IDs or names; the same normalized value is saved and exported. */
export function wordpressCategories(value:unknown):(number|string)[]{
  if(value===undefined||value===null||value==='')return [];
  const raw=typeof value==='string'?value.split(/[,，\n]/):Array.isArray(value)?value:null;if(!raw||raw.length>50)throw new Error('WordPress 分类需要最多50个已有名称或正整数ID，使用逗号分隔。');
  const result:(number|string)[]=[],seen=new Set<string>();for(const entry of raw){if(typeof entry!=='string'&&typeof entry!=='number')throw new Error('WordPress 分类只支持名称或正整数ID。');const text=String(entry).trim();if(!text)continue;let normalized:string|number=text;if(typeof entry==='number'||/^\d+$/.test(text)){const id=Number(text);if(!Number.isSafeInteger(id)||id<1)throw new Error('WordPress 分类ID需要有效的正整数。');normalized=id;}else if(text.length>200)throw new Error('WordPress 分类名称最多200字。');const key=typeof normalized==='number'?'id:'+normalized:'name:'+normalized.toLocaleLowerCase();if(!seen.has(key)){seen.add(key);result.push(normalized);}}
  return result;
}
const escape = (value:string) => value.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c] || c));
const allowedTags=['p','br','strong','em','del','h1','h2','h3','h4','h5','h6','blockquote','ul','ol','li','a','img','pre','code','hr','table','thead','tbody','tr','th','td','section'];
const safeOptions={ALLOWED_TAGS:allowedTags,ALLOWED_ATTR:['href','src','alt','title','start','colspan','rowspan'],FORBID_ATTR:['style','onerror','onclick'],ALLOW_DATA_ATTR:false};

export function safeMarkdown(body:string) {
  return DOMPurify.sanitize(marked.parse(body, {async:false,gfm:true,breaks:true}) as string,safeOptions);
}
/** Verify that styling did not alter sanitized content or allowed attributes. */
export function wechatContentPreserved(body:string,html:string){
  const clean=DOMPurify.sanitize(html,{...safeOptions,RETURN_DOM:true}) as Element;
  return clean.firstElementChild?.tagName.toLowerCase()==='section'&&clean.firstElementChild.innerHTML===safeMarkdown(body);
}
/** Inspect actual sanitized image elements, not tag-like text in attributes. */
export function wechatImageSourcesPresent(html:string){
  const tags=/<\/?[a-z][a-z0-9]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  for(const match of html.matchAll(tags))if(/^<img(?:\s|>)/i.test(match[0])){
    const image=(DOMPurify.sanitize(match[0],{ALLOWED_TAGS:['img'],ALLOWED_ATTR:['src'],RETURN_DOM:true}) as Element).querySelector('img');
    if(!image?.getAttribute('src')?.trim())return false;
  }
  return true;
}

/** Versioned, fixed styles inspired by the MIT-licensed ACKS WeChat editor.
 * Never change a v1 profile in place: a frozen task may refer to its ID.
 * No CSS or template source is accepted from a user or from Markdown.
 */
function inspiredWechatHTML(body:string,theme:'red-white-v1'|'graphite-v1'|'warm-orange-v1',type:ReturnType<typeof resolveWechatTypography>|undefined){
  const profiles={
    'red-white-v1':{paper:'#FFFCFA',text:'#3E3335',heading:'#292328',accent:'#A12937',line:'#B53543',surface:'#F8F0EE',border:'#DFCFCF',h2:'border-left:4px solid #B53543;padding-left:12px;'},
    'graphite-v1':{paper:'#FFFFFF',text:'#343940',heading:'#1A2028',accent:'#3B4654',line:'#58616E',surface:'#F3F5F7',border:'#D2D7DD',h2:'border-bottom:1px solid #58616E;padding-bottom:8px;'},
    'warm-orange-v1':{paper:'#FFFCF6',text:'#3D3330',heading:'#362823',accent:'#973B16',line:'#CE5A27',surface:'#FFF0D7',border:'#E4D2C0',h2:'border-bottom:2px solid #CE5A27;padding-bottom:8px;'},
  } as const;
  const p=profiles[theme],size=type?.size??16,lineHeight=type?.lineHeight??1.9,gap=type?.paragraphGap??20,spacing=type?.letterSpacing??0.4;
  const css:Record<string,string>={
    p:`margin:0 0 ${gap}px;font-size:${size}px;line-height:${lineHeight};letter-spacing:${spacing}px;color:${p.text};`,
    h1:`font-size:26px;line-height:1.5;font-weight:700;margin:28px 0 20px;color:${p.heading};`,
    h2:`font-size:21px;line-height:1.55;font-weight:700;margin:28px 0 16px;color:${p.heading};${p.h2}`,
    h3:`font-size:18px;line-height:1.6;font-weight:700;margin:24px 0 12px;color:${p.heading};`,
    h4:`font-size:17px;line-height:1.6;font-weight:700;margin:22px 0 10px;color:${p.heading};`,
    h5:`font-size:16px;line-height:1.6;font-weight:700;margin:20px 0 10px;color:${p.heading};`,
    h6:`font-size:15px;line-height:1.6;font-weight:700;margin:18px 0 8px;color:${p.heading};`,
    blockquote:`margin:20px 0;padding:12px 18px;border-left:3px solid ${p.line};background-color:${p.surface};color:${p.text};`,
    ul:'margin:16px 0;padding-left:25px;list-style-type:disc;',ol:'margin:16px 0;padding-left:25px;list-style-type:decimal;',
    li:`margin:8px 0;font-size:${size}px;line-height:${lineHeight};letter-spacing:${spacing}px;color:${p.text};`,
    strong:`font-weight:700;color:${p.accent};`,em:'font-style:italic;',a:`color:${p.accent};text-decoration:underline;`,
    img:'display:block;max-width:100%;height:auto;margin:20px auto;',
    pre:`display:block;margin:20px 0;padding:16px;background-color:${p.surface};color:${p.text};border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;`,
    code:'font-family:Menlo,Consolas,monospace;font-size:13px;line-height:1.75;',
    table:'width:100%;border-collapse:collapse;margin:20px 0;font-size:13px;',
    th:`padding:9px;border:1px solid ${p.border};background-color:${p.surface};color:${p.heading};text-align:left;`,
    td:`padding:9px;border:1px solid ${p.border};color:${p.text};`,hr:`margin:28px 0;border:0;border-top:1px solid ${p.border};`,
  };
  // Consume *every* sanitized tag as one token, so apparent tags inside a
  // quoted attribute cannot be styled. Literal `>` inside a quote is content.
  const html=safeMarkdown(body).replace(/<\/?([a-z][a-z0-9]*)(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi,(match,tag)=>{
    if(match[1]==='/'||!Object.hasOwn(css,tag.toLowerCase()))return match;
    return match.slice(0,-1)+` style="${css[tag.toLowerCase()]}">`;
  });
  const font=wechatFontPresets.find(font=>font.id===(type?.fontPreset||'system'))!.css;
  return `<section style="font-family:${font};${type?`font-size:${type.size}px;line-height:${type.lineHeight};letter-spacing:${type.letterSpacing}px;`:''}max-width:100%;padding:0 4px;overflow-wrap:anywhere;background-color:${p.paper};color:${p.text};">${html}</section>`;
}

export function wechatHTML(body:string,theme='editorial',typography?:unknown) {
  const configured=normalizeWechatTypography(typography),type=configured?resolveWechatTypography(configured):undefined;
  if(isInspiredWechatTheme(theme))return inspiredWechatHTML(body,theme,type);
  const accent=theme==='klein'?'#002FA7':theme==='ember'?'#E84921':'#222222';
  const css:Record<string,string>={
    p:'margin:0 0 20px;font-size:16px;line-height:1.9;letter-spacing:.4px;color:#292929;',
    h1:`font-size:26px;line-height:1.5;font-weight:700;margin:28px 0 20px;color:${accent};`,
    h2:`font-size:21px;line-height:1.55;font-weight:700;margin:28px 0 16px;padding:0 0 8px;border-bottom:2px solid ${accent};color:${accent};`,
    h3:`font-size:18px;line-height:1.6;font-weight:700;margin:24px 0 12px;color:${accent};`,
    blockquote:`margin:20px 0;padding:12px 18px;border-left:3px solid ${accent};background-color:#f5f5f5;color:#555555;`,
    ul:'margin:16px 0;padding-left:25px;list-style-type:disc;',ol:'margin:16px 0;padding-left:25px;list-style-type:decimal;',li:'margin:8px 0;font-size:16px;line-height:1.85;',
    strong:`font-weight:700;color:${accent};`,em:'font-style:italic;',a:`color:${accent};text-decoration:underline;`,
    img:'display:block;max-width:100%;height:auto;margin:20px auto;',
    pre:'display:block;margin:20px 0;padding:16px;background-color:#f4f5f6;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;',
    code:'font-family:Menlo,Consolas,monospace;font-size:13px;line-height:1.75;',
    table:'width:100%;border-collapse:collapse;margin:20px 0;font-size:13px;',th:'padding:9px;border:1px solid #d8d8d8;background-color:#f1f1f1;text-align:left;',td:'padding:9px;border:1px solid #d8d8d8;',hr:'margin:28px 0;border:0;border-top:1px solid #dddddd;',
  };
  if(type){
    css.p=`margin:0 0 ${type.paragraphGap}px;font-size:${type.size}px;line-height:${type.lineHeight};letter-spacing:${type.letterSpacing}px;color:#292929;`;
    css.li=`margin:8px 0;font-size:${type.size}px;line-height:${type.lineHeight};letter-spacing:${type.letterSpacing}px;`;
  }
  const html=safeMarkdown(body).replace(/<(p|h[1-6]|blockquote|ul|ol|li|strong|em|a|img|pre|code|table|th|td|hr)(\s[^>]*?)?>/gi,(match,tag,attrs='')=>`<${tag}${attrs} style="${css[tag.toLowerCase()]||''}">`);
  const font=wechatFontPresets.find(font=>font.id===(type?.fontPreset||'system'))!.css;
  return `<section style="font-family:${font};${type?`font-size:${type.size}px;line-height:${type.lineHeight};letter-spacing:${type.letterSpacing}px;`:''}max-width:100%;padding:0 4px;overflow-wrap:anywhere;">${html}</section>`;
}
export function splitThread(body:string) { return body.split(/^\s*---\s*$/m).map(text=>text.trim()).filter(Boolean); }
export function characterCount(body:string) { return Array.from(body).length; }
export type PlatformFormatInput={title:string;body:string;platform:string;theme?:string;typography?:unknown;cover?:string;summary?:string;assets?:any[]};
export function formatPlatform(input:PlatformFormatInput):FormatResult {
  const {title,body,platform}=input,issues:FormatIssue[]=[];
  if(!body.trim())issues.push({severity:'error',message:'正文为空。'});
  if(!title.trim()&&!['x_post','x_thread'].includes(platform))issues.push({severity:'warning',message:'尚未填写标题。'});
  const result:FormatResult={html:safeMarkdown(body),plain:body,count:characterCount(body),issues};
  if(platform==='wechat'){
    try{result.html=wechatHTML(body,input.theme,input.typography);}catch(error){if(!(error instanceof WechatTypographyError))throw error;result.html='';issues.push({severity:'error',message:error.message,code:error.code});}
    if(input.theme&&!isWechatTheme(input.theme))issues.push({severity:'warning',message:'当前版本不认识此公众号排版，预览使用默认样式；请在发布前选择并核对可用模板。',code:'unknown_wechat_theme'});
    if(!input.cover)issues.push({severity:'warning',message:'创建公众号草稿需要封面素材，发布前请在发布管理中补齐。'});
    if(/!\[/.test(body))issues.push({severity:'warning',message:'正文图片需要转存到微信素材服务；复制 HTML 不代表图片已上传。'});
    if(/\|.+\|/.test(body)||/```/.test(body))issues.push({severity:'info',message:'表格和代码采用常规内联排版，请在公众号草稿中核对实际显示。'});
  }else if(platform==='x_post'||platform==='x_thread'){
    if(hasPostMarkdown(body))issues.push({severity:'warning',code:'x_post_markdown',message:'帖文包含 Markdown 格式标记，X 会按普通文字显示。可在创作中心预览转换为纯文本后再检查。'});
    if(hasPostImages(body)||/!\[[^\]]*\](?:\(|\[)/.test(body)||/\/api\/workbench\/assets\/asset-/i.test(body))issues.push({severity:'error',message:'X 帖文使用纯文本；请移除正文中的 Markdown 图片，并通过图片工具将其添加为附件。'});
    const posts=platform==='x_thread'?splitThread(body):[body.trim()];
    result.posts=posts.map(text=>{const checked=twitter.parseTweet(text);return {text,weightedLength:checked.weightedLength,valid:checked.valid};});
    result.count=result.posts.reduce((sum,item)=>sum+item.weightedLength,0);
    result.html=result.posts.map((item,index)=>`<section class="wb-post-preview"><small>${index+1} / ${posts.length} · ${item.weightedLength} / 280</small><p>${escape(item.text).replace(/\n/g,'<br>')}</p></section>`).join('');
    result.posts.forEach((item,index)=>{if(!item.valid)issues.push({severity:'error',message:`第 ${index+1} 条帖文未通过 X 标准加权字符检查（${item.weightedLength}/280）。请缩短或重新分帖。`});});
    if(platform==='x_thread'&&posts.length<2)issues.push({severity:'info',message:'当前只有一条。使用单独一行 --- 分隔成串帖。'});
  }else if(platform==='x_article'){
    const now=new Date().toISOString();
    const article:Article={schemaVersion:'1.0.0',id:'reader-format-check',revision:0,title,body,assets:input.assets||[],createdAt:now,updatedAt:now};
    const conversion=convert(body);result.conversion=conversion;
    issues.push(...validateConversion(article,conversion).map(issue=>{
      const remoteImage=issue.code==='MISSING_IMAGE'&&conversion.nodes.some(node=>node.kind==='image'&&node.line===issue.line&&(/https?:\/\//i.test(node.path||'')||/^\/api\/workbench\/assets\/asset-[0-9a-f-]+$/i.test(node.path||'')));
      return {severity:remoteImage?'warning' as const:issue.severity,message:remoteImage?'远程图片需要由支持媒体上传的发布连接器转存，尚未绑定平台媒体标识。':issue.message,line:issue.line,code:issue.code};
    }));
    try{result.request=materializeXRequest(article,conversion);}catch(error){issues.push({severity:'warning',message:(error as Error).message});}
  }
  return result;
}
export function htmlDocument(title:string,html:string){return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title></head><body><article>${html}</article></body></html>`;}
