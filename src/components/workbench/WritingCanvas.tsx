'use client';
import {useEffect,useMemo,useRef,useState} from 'react';
import {marked,type Token,type TokensList} from 'marked';
import DOMPurify from 'isomorphic-dompurify';
import {inlineFormat,lineFormat,type TextTransform,type LineStyle} from '@/lib/vendor/x-editor/editorFormatting';
import './writing-canvas.css';

type Block={from:number;to:number;raw:string;type:string;html:string;editable:boolean};
type Draft={source:string;from:number;to:number;raw:string;value:string};
const drafts=new Map<string,Draft>();
let guardedWindow:Window|undefined;
const guardUnload=(event:BeforeUnloadEvent)=>{if(drafts.size){event.preventDefault();event.returnValue='';}};
function guardSessionDrafts(){if(typeof window==='undefined'||guardedWindow===window)return;guardedWindow?.removeEventListener('beforeunload',guardUnload);guardedWindow=window;window.addEventListener('beforeunload',guardUnload);}
const maxChars=250_000,maxBlocks=2000;
// Recovery is opt-in and belongs only to the current browser tab. It is not
// part of the server backup and never changes the authenticated record itself.
type Recovery={version:1;ownerId:string;recordId:string;state:'empty'|'editing'|'applied';draft:Draft|null};
const storageKey=(owner:string,id:string)=>'reader.canvas.recovery.v1:'+JSON.stringify([owner,id]);
function validDraft(value:unknown):value is Draft{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const d=value as Draft;
 return typeof d.source==='string'&&d.source.length<=maxChars&&Number.isSafeInteger(d.from)&&Number.isSafeInteger(d.to)&&d.from>=0&&d.to>=d.from&&d.to<=d.source.length&&typeof d.raw==='string'&&d.source.slice(d.from,d.to)===d.raw&&typeof d.value==='string'&&d.value.length<=500_000;
}
function readRecovery(owner:string,id:string):Recovery|null{
 if(typeof window==='undefined'||!owner||!id)return null;
 try{const raw=window.sessionStorage.getItem(storageKey(owner,id));if(!raw||raw.length>5_000_000)return null;const data=JSON.parse(raw) as Recovery;
  if(!data||data.version!==1||data.ownerId!==owner||data.recordId!==id||!['empty','editing','applied'].includes(data.state))return null;
  if(data.state==='empty')return data.draft===null?data:null;
  return validDraft(data.draft)?data:null;
 }catch{return null;}
}
function pendingDraft(entry:Recovery|null,body:string):Draft|undefined{
 if(!entry?.draft)return undefined;
 const d=entry.draft,applied=d.source.slice(0,d.from)+d.value+d.source.slice(d.to);
 // Applied content may still be waiting for the server autosave. Keep its
 // checkpoint until the user opts out or starts another block, but only offer
 // recovery if the currently loaded document does not contain that result.
 return entry.state==='applied'&&body===applied?undefined:d;
}
export function hasCanvasRecovery(owner:string|undefined,id:string,body:string){
 if(!owner||!id)return false;
 return !!drafts.get(JSON.stringify([owner,id]))||!!pendingDraft(readRecovery(owner,id),body);
}
const editableTypes=new Set(['paragraph','heading','blockquote','list','code','table','hr','text']);
const labels:Record<string,string>={paragraph:'段落',heading:'标题',blockquote:'引用',list:'列表',code:'代码',table:'表格',hr:'分隔线',def:'引用定义',html:'HTML',text:'文本'};
const safeOptions={ALLOWED_TAGS:['p','br','strong','em','del','h1','h2','h3','h4','h5','h6','blockquote','ul','ol','li','a','img','pre','code','hr','table','thead','tbody','tr','th','td'],ALLOWED_ATTR:['href','src','alt','title','start','colspan','rowspan'],FORBID_ATTR:['style','onerror','onclick'],ALLOW_DATA_ATTR:false};

/** The lexer may normalize line endings. Refuse canvas editing unless every
 * original code unit is accounted for, including whitespace and definitions. */
export function canvasBlocks(source:string):{blocks:Block[];error:string}{
 if(source.length>maxChars)return {blocks:[],error:'正文超过画布解析上限，请使用源码编辑。'};
 try{
  const tokens=marked.lexer(source,{gfm:true,breaks:true});
  if(tokens.length>maxBlocks||tokens.map(token=>token.raw).join('')!==source)return {blocks:[],error:'此正文无法逐字安全映射到画布，请使用源码编辑。'};
  let offset=0;const blocks:Block[]=[];
  for(const token of tokens){const from=offset;offset+=token.raw.length;if(token.type==='space')continue;
   const editable=editableTypes.has(token.type);let html='';
   if(editable){const single=Object.assign([token] as Token[],{links:tokens.links}) as TokensList;html=DOMPurify.sanitize(marked.parser(single,{gfm:true,breaks:true}),safeOptions);}
   blocks.push({from,to:offset,raw:token.raw,type:token.type,html,editable});
  }
  if(!blocks.length&&!source)blocks.push({from:0,to:0,raw:'',type:'paragraph',html:'',editable:true});
  return {blocks,error:''};
 }catch{return {blocks:[],error:'正文解析失败，请继续使用源码编辑。'};}
}

/** Session draft keyed by owner and record. Browser-tab recovery is explicit opt-in. */
export function WritingCanvas({body,ownerId,recordId,apply,onBlocked}:{body:string;ownerId?:string;recordId:string;apply:(expected:string,from:number,to:number,value:string)=>boolean;onBlocked:(blocked:boolean)=>void}){
 const key=ownerId&&recordId?JSON.stringify([ownerId,recordId]):'';
 const [entry]=useState(()=>ownerId&&recordId?readRecovery(ownerId,recordId):null),[initial]=useState(()=>key?(drafts.get(key)||pendingDraft(entry,body)):undefined);
 const restored=useRef(!!initial),priorRecovery=useRef<Recovery|null>(null);
 const [draft,setDraft]=useState<Draft|undefined>(initial),[composing,setComposing]=useState(false),[message,setMessage]=useState(''),[recoveryEnabled,setRecoveryEnabled]=useState(!!entry),[recoveryError,setRecoveryError]=useState('');
 const recoveryRef=useRef(!!entry);
 const current=useRef({key,draft,composing}),textarea=useRef<HTMLTextAreaElement>(null);current.current={key,draft,composing};
 const parsed=useMemo(()=>canvasBlocks(body),[body]);
 useEffect(()=>{const recovered=current.current.draft;if(recovered&&key){drafts.set(key,recovered);guardSessionDrafts();}onBlocked(!!recovered);return()=>onBlocked(false);},[onBlocked,key]);
 useEffect(()=>{if(draft&&textarea.current){textarea.current.focus();textarea.current.setSelectionRange(textarea.current.value.length,textarea.current.value.length);}},[!!draft]);
 const saveRecovery=(next:Draft|null,state:Recovery['state'])=>{
  if(!recoveryRef.current||!ownerId||!recordId)return;
  try{if(next&&!validDraft(next))throw new Error('当前草稿超出临时恢复容量。');window.sessionStorage.setItem(storageKey(ownerId,recordId),JSON.stringify({version:1,ownerId,recordId,state,draft:next} satisfies Recovery));setRecoveryError('');}
  catch{setRecoveryError('当前修改未能保存到标签页恢复区，请先复制内容或应用当前块；不要依赖刷新恢复。');}
 };
 const enableRecovery=()=>{if(!ownerId||!recordId)return;recoveryRef.current=true;setRecoveryEnabled(true);saveRecovery(current.current.draft??null,current.current.draft?'editing':'empty');};
 const disableRecovery=()=>{if(!ownerId||!recordId)return;if(!window.confirm('停用并清除本标签页中此稿件的恢复副本？当前正在编辑的块仍保留在页面内存。'))return;try{window.sessionStorage.removeItem(storageKey(ownerId,recordId));recoveryRef.current=false;setRecoveryEnabled(false);setRecoveryError('');}catch{setRecoveryError('无法清除标签页恢复副本，请检查浏览器存储权限。');}};
 const entryForPrior=()=>{const previous=ownerId&&recordId&&recoveryRef.current?readRecovery(ownerId,recordId):null;return previous?.state==='applied'?previous:null;};
 const begin=(block:Block)=>{if(!key||draft||!block.editable)return;priorRecovery.current=entryForPrior();const next={source:body,from:block.from,to:block.to,raw:block.raw,value:block.raw};drafts.set(key,next);guardSessionDrafts();current.current.draft=next;saveRecovery(next,'editing');onBlocked(true);setDraft(next);setMessage('');};
 const append=()=>{if(!key||draft||parsed.error)return;priorRecovery.current=entryForPrior();const separator=!body?'':body.endsWith('\n\n')?'':body.endsWith('\n')?'\n':'\n\n';const next={source:body,from:body.length,to:body.length,raw:'',value:separator};drafts.set(key,next);guardSessionDrafts();current.current.draft=next;saveRecovery(next,'editing');onBlocked(true);setDraft(next);setMessage('');};
 const update=(value:string)=>{const old=current.current.draft;if(!old||!current.current.key)return;const next={...old,value};drafts.set(current.current.key,next);current.current.draft=next;saveRecovery(next,'editing');setDraft(next);};
 const formatBlock=(transform:(value:string,from:number,to:number)=>TextTransform)=>{
  const input=textarea.current,old=current.current.draft;if(!input||!old||current.current.composing)return;
  const next=transform(old.value,input.selectionStart,input.selectionEnd);update(next.text);
  requestAnimationFrame(()=>{const active=textarea.current;if(active&&current.current.draft?.value===next.text&&!current.current.composing){active.focus();active.setSelectionRange(next.from,next.to);}});
 };
 const formatInline=(open:string,close=open,placeholder='文字')=>formatBlock((value,from,to)=>inlineFormat(value,from,to,open,close,placeholder));
 const formatLine=(style:LineStyle)=>formatBlock((value,from,to)=>lineFormat(value,from,to,style));
 const blockPreview=useMemo(()=>{
  if(!draft)return '';
  if(draft.value.length>20_000)return '';
  try{return DOMPurify.sanitize(marked.parse(draft.value,{gfm:true,breaks:true,async:false}),safeOptions);}catch{return '';}
 },[draft?.value]);
 const discard=()=>{const old=current.current.draft;if(current.current.composing)return;if(old&&old.value!==old.raw&&!window.confirm('放弃当前块尚未应用的修改？'))return;if(key)drafts.delete(key);const prior=priorRecovery.current;saveRecovery(prior?.draft||null,prior?'applied':'empty');priorRecovery.current=null;current.current.draft=undefined;onBlocked(false);setDraft(undefined);setMessage('');};
 const commit=()=>{const old=current.current.draft;if(!old||current.current.composing)return;if(old.source!==body||!apply(old.source,old.from,old.to,old.value)){setMessage('正文已变化，当前块未应用。请复制修改后取消，再核对最新源码。');return;}if(key)drafts.delete(key);saveRecovery(old,'applied');priorRecovery.current=null;current.current.draft=undefined;onBlocked(false);setDraft(undefined);setMessage('');};
 const rendered=useMemo(()=>draft?canvasBlocks(draft.source):parsed,[draft?.source,parsed]);
 const displayBlocks=draft&&!rendered.blocks.some(block=>block.from===draft.from&&block.to===draft.to&&block.raw===draft.raw)?[...rendered.blocks,{from:draft.from,to:draft.to,raw:draft.raw,type:'text',html:'',editable:true}]:rendered.blocks;
 return <section className="wb-writing-canvas" aria-label="Markdown 写作画布">
  <div className="wb-canvas-intro"><div><strong>写作画布</strong><p>点击内容块编辑 Markdown，应用后与源码和各平台预览同步。未编辑的原文保持原样。</p></div><span>BLOCK / EDIT</span></div>
  <div className="wb-notice"><p>刷新恢复为可选功能。开启后，当前块及其来源正文会以明文临时保存在本标签页的浏览器 sessionStorage；关闭标签页或清理站点数据可能丢失，不跨设备，也不包含在工作台备份中。请勿在不可信的设备上开启。</p>{key&&<button type="button" className="wb-button" onClick={recoveryEnabled?disableRecovery:enableRecovery}>{recoveryEnabled?'停用并清除标签页恢复副本':'开启本标签页刷新恢复'}</button>}{recoveryEnabled&&<p role="status">已为此稿件开启标签页恢复。应用块后仍保留恢复副本，以防服务器自动保存尚未完成。</p>}{recoveryError&&<p role="alert" className="wb-alert">{recoveryError}</p>}</div>
  {!key&&<p role="alert">请先确认当前账号和稿件，再使用写作画布。</p>}
  {restored.current&&draft&&<p role="status" className="wb-notice">已找到此稿件的未应用块恢复内容。请核对后应用或复制；若正文已变化，不会自动覆盖。</p>}
  {parsed.error&&!draft&&<p className="wb-alert" role="alert">{parsed.error}</p>}
  {draft&&draft.source!==body&&<p className="wb-alert" role="alert">正文已变化，当前块草稿仍保留，不能直接覆盖新正文。</p>}
  {displayBlocks.map((block,index)=>{
   const active=!!draft&&block.from===draft.from&&block.to===draft.to&&block.raw===draft.raw;
   if(active)return <div className="wb-canvas-active" key={'active:'+block.from}><div className="wb-canvas-format" role="toolbar" aria-label="内容块格式工具"><button type="button" disabled={composing} onMouseDown={event=>event.preventDefault()} onClick={()=>formatInline('**')}>加粗</button><button type="button" disabled={composing} onMouseDown={event=>event.preventDefault()} onClick={()=>formatInline('*')}>斜体</button><button type="button" disabled={composing} onMouseDown={event=>event.preventDefault()} onClick={()=>formatInline('`')}>行内代码</button><button type="button" disabled={composing} onMouseDown={event=>event.preventDefault()} onClick={()=>formatInline('[','](https://)','链接文字')}>链接</button><button type="button" disabled={composing} onMouseDown={event=>event.preventDefault()} onClick={()=>formatLine({type:'heading',level:2})}>标题</button><button type="button" disabled={composing} onMouseDown={event=>event.preventDefault()} onClick={()=>formatLine({type:'quote'})}>引用</button><button type="button" disabled={composing} onMouseDown={event=>event.preventDefault()} onClick={()=>formatLine({type:'bullet'})}>列表</button></div><label>编辑{labels[block.type]||'内容块'}<textarea ref={textarea} aria-label="编辑当前 Markdown 内容块" rows={Math.min(18,Math.max(4,draft.value.split('\n').length+1))} value={draft.value} onChange={event=>update(event.target.value)} onCompositionStart={()=>{current.current.composing=true;setComposing(true);}} onCompositionEnd={event=>{update(event.currentTarget.value);current.current.composing=false;setComposing(false);}}/></label>{blockPreview&&<div className="wb-canvas-block-preview"><span>内容块预览</span><div className="wb-canvas-render" dangerouslySetInnerHTML={{__html:blockPreview}}/></div>}{draft.value.length>20_000&&<p>内容块较长，预览暂停；正文编辑和应用仍可使用。</p>}<p>修改只作用于此块；应用前切换、保存和导出会暂停。可在源码模式使用完整格式工具。</p>{message&&<p role="alert" className="wb-alert">{message}</p>}<div className="wb-actions"><button type="button" className="primary" disabled={composing} onClick={commit}>应用当前块</button><button type="button" className="wb-button" disabled={composing} onClick={discard}>取消编辑</button></div></div>;
   return <div key={block.from+':'+index} className={'wb-canvas-block '+(!block.editable?'is-readonly':'')} role={block.editable?'button':undefined} tabIndex={block.editable&&!draft&&!!key?0:undefined} aria-disabled={block.editable?!!draft||!key:undefined} aria-label={block.editable?'编辑'+(labels[block.type]||'内容块'):undefined} onClick={event=>{if((event.target as Element).closest('a'))event.preventDefault();begin(block);}} onKeyDown={event=>{if((event.key==='Enter'||event.key===' ')&&event.target===event.currentTarget){event.preventDefault();begin(block);}}}>
    <span className="wb-canvas-kind">{labels[block.type]||'原始内容'}{!block.editable?' · 源码中编辑':''}</span>{block.editable?(block.html?<div className="wb-canvas-render" dangerouslySetInnerHTML={{__html:block.html}}/>:<p className="wb-muted">点击开始写作</p>):<pre>{block.raw}</pre>}
   </div>;
  })}
  {!rendered.error&&rendered.blocks.length===0&&<p>当前文档仅含空白，原有空白会保留；可在文末添加内容。</p>}
  {!rendered.error&&<button type="button" className="wb-button wb-canvas-append" disabled={!key||!!draft} onClick={append}>在文末添加内容</button>}
 </section>;
}
