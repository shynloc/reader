'use client';
import {publicationPlatform} from '../../lib/workbench/publication-platform';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, download, save, type PageProps, type WBRecord } from './api';
import { Empty, Field, Modal, Panel, Tag } from './UI';
import {ImportedMaterialsNotice,acknowledgeImportedMaterials,inheritImportedMaterials,type DerivedReviewSnapshot} from './ImportedMaterialsNotice';
import {PortableEditorExport} from './PortableEditorExport';
import {AIRevisionReview,type AICandidate} from './AIRevisionReview';
import {WechatPresets} from './WechatPresets';
import {PlatformCompare} from './PlatformCompare';
import {DocumentOutline} from './DocumentOutline';
import {XRenderPanel} from './XRenderPanel';
import {CreationAssetPicker} from './CreationAssetPicker';
import {WritingCanvas,hasCanvasRecovery} from './WritingCanvas';
import {generateXRender} from '@/lib/workbench/x-render-client';
import {renderXNode} from '@/lib/vendor/x-editor/renderNode';
import {convert} from '@/lib/vendor/x-editor/convert';
import {sha256} from '@/lib/vendor/x-editor/types';
import {canonical} from '@/lib/workbench/idempotency-canonical';
import {normalizeWechatTypography,resolveWechatTypography,wechatFontPresets,wechatTypographyLimits,type WechatTypography} from '@/lib/wechat-typography';
import {isWechatTheme,wechatThemes} from '@/lib/wechat-themes';
import {captureEditorTypography,editorTypographyPatch,editorVersionSignature,historyTypographyFields,restoredEditorTypography,type TypographyHistory} from '@/lib/workbench/creation-typography';
import {buildTopicProjectContext} from '@/lib/workbench/topic-brief';
import {flushStableDraft} from '@/lib/workbench/leave-guard';
import {accountDisplayName} from '@/lib/workbench/account-label';
import { formatPlatform, htmlDocument, platforms, wordpressCategories, type FormatResult } from '@/lib/platform-format';
import {XPostConversion} from './XPostConversion';
import {safeDisplayPreview} from '@/lib/workbench/safe-display-preview';
import { MarkdownEditor, type EditorHandle } from '@/lib/vendor/x-editor/MarkdownEditor';
import { applySourceBaseline, canonicalSourceJSON, compareSourceBaseline, createSourceBaseline, sourceContextText, sourceSnapshot, withBoundedDraftHistory, type BaselineComparison, type DraftHistoryVersion, type SourceSnapshot } from '@/lib/workbench/source-baseline';
import './creation-baseline.css';
import './creation-focus.css';
import './creation-chrome.css';
import './creation-typography.css';

type Message={role:'user'|'assistant';content:string;at?:string};
type Version=DraftHistoryVersion&TypographyHistory;
type BaselineReview={source:WBRecord;variant:WBRecord;comparison:BaselineComparison};
const text=(value:unknown)=>typeof value==='string'?value:'';
const editorSignature=(title:string,body:string,meta?:Record<string,unknown>)=>JSON.stringify([title,body,meta||null]);
const metadata=(data:Record<string,any>)=>({platform:text(data.platform)||'wechat',theme:text(data.theme)||'editorial',accountId:text(data.accountId),summary:text(data.summary),cover:text(data.cover),slug:text(data.slug),tags:Array.isArray(data.tags)?data.tags.join(', '):text(data.tags),categories:Array.isArray(data.categories)?data.categories.map((value:unknown)=>String(value)).join(', '):text(data.categories),mediaAssets:Array.isArray(data.mediaAssets)?data.mediaAssets.filter(x=>typeof x==='string'):[]});
const creationAccount=(data:Record<string,any>)=>{if(Object.prototype.hasOwnProperty.call(data,'creationAccountId'))return text(data.creationAccountId);if(text(data.accountId))return text(data.accountId);const ids=Array.isArray(data.accountIds)?[...new Set(data.accountIds.filter((id:unknown):id is string=>typeof id==='string'&&!!id))]:[];return ids.length===1?String(ids[0]):'';};
const asHistory=(value:unknown):Version[]=>Array.isArray(value)?value.filter(x=>x&&typeof x.body==='string').map(entry=>{const {typography,...fields}=entry;return {...fields,...historyTypographyFields(entry)};}):[];
const asMessages=(value:unknown):Message[]=>Array.isArray(value)?value.filter(x=>x&&['user','assistant'].includes(x.role)&&typeof x.content==='string'):[];
function changeRegion(before:string,after:string){let prefix=0,suffix=0;while(prefix<before.length&&prefix<after.length&&before[prefix]===after[prefix])prefix++;while(suffix<before.length-prefix&&suffix<after.length-prefix&&before[before.length-suffix-1]===after[after.length-suffix-1])suffix++;return {before:before.slice(prefix,before.length-suffix),after:after.slice(prefix,after.length-suffix),prefix:before.slice(Math.max(0,prefix-150),prefix),suffix:suffix?before.slice(before.length-suffix,before.length-suffix+150):''};}

export function CreationPage({store,refresh,refreshStrict,ownerId,notify,navigate,selection,registerLeaveGuard,leaving=false,coverage,loadMore}:PageProps){
  const projects=store.projects||[],variants=store.variants||[],topics=store.topics||[],accounts=store.accounts||[],models=store.models||[];
  const [projectId,setProjectId]=useState(''),[variantId,setVariantId]=useState(''),[query,setQuery]=useState('');
  const [title,setTitle]=useState(''),[body,setBody]=useState(''),[savedSig,setSavedSig]=useState('');
  const [editorMode,setEditorMode]=useState<'source'|'canvas'>('source'),[canvasBlocked,setCanvasBlocked]=useState(false);
  const canvasBlockedRef=useRef(false);
  const handleCanvasBlocked=useCallback((blocked:boolean)=>{canvasBlockedRef.current=blocked;setCanvasBlocked(blocked);},[]);
  const [contextText,setContextText]=useState(''),[platform,setPlatform]=useState('wechat'),[theme,setTheme]=useState('editorial');
  const [accountId,setAccountId]=useState(''),[summary,setSummary]=useState(''),[cover,setCover]=useState(''),[slug,setSlug]=useState(''),[tags,setTags]=useState('');
  const [mediaAssets,setMediaAssets]=useState<string[]>([]);
  const [typography,setTypography]=useState<WechatTypography|undefined>(),[typographyError,setTypographyError]=useState('');
  const [categories,setCategories]=useState(''),[sourceAccountId,setSourceAccountId]=useState('');
  const [contextCollapsed,setContextCollapsed]=useState(false),[assistantCollapsed,setAssistantCollapsed]=useState(false);
  const [editorSettingsOpen,setEditorSettingsOpen]=useState(true);
  useEffect(()=>{if(typeof window.matchMedia==='function'&&window.matchMedia('(max-width: 780px)').matches)setEditorSettingsOpen(false);},[]);
  const [saving,setSaving]=useState(false),[error,setError]=useState(''),[creating,setCreating]=useState(false),[createTitle,setCreateTitle]=useState(''),[createTopic,setCreateTopic]=useState('');
  const [historyOpen,setHistoryOpen]=useState(false),[compareOpen,setCompareOpen]=useState(false),[previewTab,setPreviewTab]=useState<'preview'|'issues'|'structure'>('preview');
  const [formatted,setFormatted]=useState<FormatResult|null>(null),[messages,setMessages]=useState<Message[]>([]),[chatInput,setChatInput]=useState(''),[modelId,setModelId]=useState('');
  const [generating,setGenerating]=useState(false),[aiCandidate,setAiCandidate]=useState<AICandidate|null>(null),[chatError,setChatError]=useState('');
  const [imageOpen,setImageOpen]=useState(false),[imageUrl,setImageUrl]=useState(''),[imageAlt,setImageAlt]=useState('');
  const [imageTarget,setImageTarget]=useState<'body'|'cover'>('body'),[uploading,setUploading]=useState(false);
  const [imageUploadResults,setImageUploadResults]=useState<Array<{name:string;status:string}>>([]);
  const imageUploadInFlight=useRef(false);
  useEffect(()=>{setImageOpen(false);setImageUrl('');setImageAlt('');setImageTarget('body');setImageUploadResults([]);},[ownerId,projectId,variantId]);
  const [showArchived,setShowArchived]=useState(false);
  const [editorTheme,setEditorTheme]=useState<'light'|'dark'>('light');
  const [contextSaved,setContextSaved]=useState(''),[baselineStates,setBaselineStates]=useState<Record<string,BaselineComparison>>({});
  const [baselineChecking,setBaselineChecking]=useState(false),[baselineCheckError,setBaselineCheckError]=useState('');
  const [baselineReview,setBaselineReview]=useState<BaselineReview|null>(null),[baselineBusy,setBaselineBusy]=useState(false),[baselineError,setBaselineError]=useState(''),[rebuildConsent,setRebuildConsent]=useState(false);
  const [serverHistory,setServerHistory]=useState<Version[]>([]),[historyLoading,setHistoryLoading]=useState(false),[historyError,setHistoryError]=useState('');
  const [materialsBusy,setMaterialsBusy]=useState(false);
  const [xRendering,setXRendering]=useState(false);
  const xRenderInFlight=useRef(false);
  const [switching,setSwitching]=useState(false);
  const compareButton=useRef<HTMLButtonElement>(null),compareOpening=useRef(false);
  const refs=useRef(new Map<string,WBRecord>()),queue=useRef<Promise<unknown>>(Promise.resolve()),loaded=useRef(''),seenSelection=useRef(''),editor=useRef<EditorHandle>(null),file=useRef<HTMLInputElement>(null);
  const currentEditorId=useRef('');currentEditorId.current=variantId||projectId;
  const currentDraft=useRef({body,ownerId});currentDraft.current={body,ownerId};
  const mounted=useRef(true),editorTransition=useRef<Promise<void>|null>(null),leavePending=useRef(false);leavePending.current=leaving||switching;
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;currentEditorId.current='';};},[]);
  for(const item of [...projects,...variants])if(!refs.current.has(item.id))refs.current.set(item.id,item);
  const project=projects.find(x=>x.id===projectId),projectVariants=variants.filter(x=>x.data.projectId===projectId);
  const cachedSource=refs.current.get(projectId),sourceRecord=cachedSource&&(!project||cachedSource.revision>project.revision)?cachedSource:project;
  const liveVariants=projectVariants.map(item=>{const cached=refs.current.get(item.id);return cached&&cached.revision>item.revision?cached:item;});
  const active=variantId?(refs.current.get(variantId)||variants.find(x=>x.id===variantId)):(refs.current.get(projectId)||project);
  const dirty=editorSignature(title,body,variantId?{platform,theme,accountId,summary,cover,slug,tags,categories,mediaAssets,typography}:{creationAccountId:sourceAccountId,typography})!==savedSig;
  const count=Array.from(body).length;
  const contextDirty=contextText!==contextSaved;
  const sourceKey=sourceRecord?canonicalSourceJSON(sourceSnapshot(sourceRecord.data)):'';
  const sourceContext=sourceContextText(sourceRecord?.data.context??'');
  const variantBaselineKey=liveVariants.map(item=>item.id+':'+item.revision+':'+canonicalSourceJSON(item.data.sourceBaseline??null)).join('|');
  function loadCurrent(record:WBRecord,sourceOverride?:WBRecord){
    const changedEditor=loaded.current!==record.id;loaded.current=record.id;
    const nextTitle=text(record.data.title),nextBody=text(record.data.body),meta=metadata(record.data);
    let nextTypography:WechatTypography|undefined;try{nextTypography=normalizeWechatTypography(record.data.typography);setTypographyError('');}catch(cause){setTypographyError((cause as Error).message+' 请明确重置排版后再保存。');}setTypography(nextTypography);
    if(hasCanvasRecovery(ownerId,record.id,nextBody))setEditorMode('canvas');else if(changedEditor)setEditorMode('source');
    setTitle(nextTitle);setBody(nextBody);setSavedSig(editorSignature(nextTitle,nextBody,record.kind==='variants'?{...meta,typography:nextTypography}:{creationAccountId:creationAccount(record.data),typography:nextTypography}));
    setPlatform(meta.platform);setTheme(meta.theme);setAccountId(meta.accountId);setSummary(meta.summary);setCover(meta.cover);setSlug(meta.slug);setTags(meta.tags);setCategories(meta.categories);setMediaAssets(meta.mediaAssets);setError('');setAiCandidate(null);
    const cached=refs.current.get(projectId),stored=projects.find(x=>x.id===projectId),source=sourceOverride||(record.kind==='projects'?record:cached&&(!stored||cached.revision>stored.revision)?cached:stored);
    setSourceAccountId(creationAccount(source?.data||{}));
    const materials=sourceContextText(source?.data.context??'');setContextText(materials);setContextSaved(materials);setMessages(asMessages(source?.data.messages));
  }
  async function reloadCurrent(){
    const id=variantId||projectId;if(!id)return;
    if(canvasBlockedRef.current)throw new Error('请先应用或取消写作画布中的当前块。');
    const expectedOwner=ownerId;const guard=()=>{if(canvasBlockedRef.current||!mounted.current||currentEditorId.current!==id||currentDraft.current.ownerId!==expectedOwner)throw new Error('文稿或画布编辑已变化，请重新核对。');};
    download('保存冲突-本地稿件.json',JSON.stringify({title,body,typography,...(variantId?{platform,theme,accountId,summary,cover,slug,tags,categories,mediaAssets}:{context:contextText,creationAccountId:sourceAccountId})},null,2));
    await queue.current;guard();
    const response=await api('records/'+(variantId?'variants':'projects')+'/'+encodeURIComponent(id));
    guard();
    const current=response.item as WBRecord;if(!current)throw new Error('服务器没有返回文稿，请稍后重试。');
    if(variantId){const source=await api('records/projects/'+encodeURIComponent(projectId));guard();if(source.item)refs.current.set(projectId,source.item);}
    refs.current.set(current.id,current);loadCurrent(current);await refresh();notify('已先导出本地稿件，再载入服务器最新版本。');
  }
  useEffect(()=>{const apply=()=>setEditorTheme(document.documentElement.dataset.theme==='light'?'light':'dark');apply();const observer=new MutationObserver(apply);observer.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});return()=>observer.disconnect();},[]);

  useEffect(()=>{
    if(selection&&seenSelection.current!==selection){const found=projects.find(x=>x.id===selection)||projects.find(x=>variants.some(v=>v.id===selection&&v.data.projectId===x.id));if(found){seenSelection.current=selection;setProjectId(found.id);setVariantId(variants.some(v=>v.id===selection)?selection:'');return;}}
    if(!projectId&&projects.length)setProjectId(projects.find(x=>x.data.status!=='archived')?.id||projects[0].id);
  },[selection,projects,variants,projectId]);
  useEffect(()=>{
    const key=variantId||projectId;if(!key||loaded.current===key)return;
    const record=refs.current.get(key);if(!record)return;loadCurrent(record);
  },[projectId,variantId,projects,variants]);
  useEffect(()=>{if(!modelId&&models.length)setModelId(models.find(x=>x.data.default||x.data.task==='creation')?.id||models[0].id);},[models,modelId]);
  useEffect(()=>{
    if(contextText===contextSaved){setContextText(sourceContext);setContextSaved(sourceContext);}
  },[projectId,sourceContext]);
  useEffect(()=>{
    if(!sourceRecord){setBaselineStates({});return;}
    let alive=true;setBaselineChecking(true);setBaselineCheckError('');
    Promise.all(liveVariants.map(async item=>[item.id,await compareSourceBaseline(item.data.sourceBaseline,sourceRecord)] as const)).then(results=>{if(alive)setBaselineStates(Object.fromEntries(results));}).catch(e=>{if(alive){setBaselineStates({});setBaselineCheckError((e as Error).message);}}).finally(()=>{if(alive)setBaselineChecking(false);});
    return()=>{alive=false;};
  },[projectId,sourceRecord?.revision,sourceKey,variantBaselineKey]);
  useEffect(()=>{
    let alive=true;Promise.resolve().then(()=>formatPlatform({title,body,platform:variantId?platform:'wordpress',theme,cover,summary,typography})).then(result=>{if(alive)setFormatted(result);}).catch(e=>{if(alive)setFormatted({html:'',plain:body,count,issues:[{severity:'error',message:(e as Error).message}]});});
    return()=>{alive=false;};
  },[title,body,platform,theme,cover,summary,typography,variantId,count]);

  const persist=useCallback(async(reason='手动保存',override?:{title:string;body:string}&TypographyHistory)=>{
    const id=variantId||projectId;if(!id)return null;
    if(canvasBlockedRef.current)throw new Error('请先应用或取消写作画布中的当前块。');
    if(typographyError)throw new Error(typographyError);
    const nextTitle=override?.title??title,nextBody=override?.body??body;
    const nextTypography=override&&Object.prototype.hasOwnProperty.call(override,'typography')?normalizeWechatTypography(override.typography):normalizeWechatTypography(typography);
    const task=async()=>{
      const item=refs.current.get(id);if(!item)throw new Error('当前文稿尚未载入。');
      setSaving(true);
      try{
        const history=[...asHistory(item.data.history)],oldTitle=text(item.data.title),oldBody=text(item.data.body);
        let oldTypography:TypographyHistory;try{oldTypography=captureEditorTypography(item.data);}catch{oldTypography={};}const oldVersion={title:oldTitle,body:oldBody,...oldTypography};
        if(editorVersionSignature(oldVersion)!==editorVersionSignature({title:nextTitle,body:nextBody,typography:nextTypography??null})&&(oldTitle||oldBody)){
          const last=history.at(-1);if(!last||editorVersionSignature(last)!==editorVersionSignature(oldVersion))history.push({id:crypto.randomUUID(),...oldVersion,at:item.updatedAt,reason});
        }
        const data=withBoundedDraftHistory({...item.data,title:nextTitle,body:nextBody,...editorTypographyPatch(item.data,nextTypography),...(variantId?{platform,theme,accountId,summary,cover,slug,mediaAssets,tags:tags.split(/[,，]/).map(x=>x.trim()).filter(Boolean),...(platform==='wordpress'?{categories:wordpressCategories(categories)}:{})}:{creationAccountId:sourceAccountId||null})},history);
        const saved=await save(variantId?'variants':'projects',data,item);refs.current.set(id,saved);if(mounted.current&&currentEditorId.current===id){setSavedSig(editorSignature(nextTitle,nextBody,variantId?{platform,theme,accountId,summary,cover,slug,tags,categories,mediaAssets,typography:nextTypography}:{creationAccountId:sourceAccountId,typography:nextTypography}));setError('');}await refresh();return saved;
      }catch(e){if(mounted.current&&currentEditorId.current===id)setError((e as Error).message);throw e;}finally{if(mounted.current&&currentEditorId.current===id)setSaving(false);}
    };
    const result=queue.current.then(task,task);queue.current=result.catch(()=>{});return result;
  },[variantId,projectId,title,body,platform,theme,accountId,summary,cover,slug,tags,categories,mediaAssets,typography,typographyError,sourceAccountId,refresh]);
  useEffect(()=>{
    if(!dirty||!active||error||typographyError||baselineBusy||baselineReview||materialsBusy||compareOpen||leaving||switching||canvasBlocked)return;
    const timer=setTimeout(()=>{if(!compareOpening.current)persist('自动保存前版本').catch(()=>{});},1400);return()=>clearTimeout(timer);
  },[dirty,title,body,active?.id,error,typographyError,persist,baselineBusy,baselineReview,materialsBusy,compareOpen,leaving,switching,canvasBlocked]);
  useEffect(()=>{const guard=(event:BeforeUnloadEvent)=>{if(dirty||contextDirty||saving||generating||switching||canvasBlockedRef.current){event.preventDefault();event.returnValue='';}};addEventListener('beforeunload',guard);return()=>removeEventListener('beforeunload',guard);},[dirty,contextDirty,saving,generating,switching]);

  async function switchEditor(nextProject:string,nextVariant=''){
    if(xRenderInFlight.current){notify('正在处理 X 文章图片，请完成后再切换稿件。');return;}
    if(nextProject===projectId&&nextVariant===variantId)return;
    if(registerLeaveGuard){navigate('create',nextVariant||nextProject);return;}
    try{await runEditorTransition(async()=>activateEditor(nextProject,nextVariant));}catch(e){notify('请先解决保存问题，再切换文稿：'+(e as Error).message);}
  }
  async function createProject(incoming?:{title:string;body:string;typography?:WechatTypography}){
    if(materialsBusy)return;
    let destination='';
    try{
      await runEditorTransition(async()=>{
      const topic=topics.find(x=>x.id===createTopic);
      const materialPack=topic?buildTopicProjectContext(topic,store.articles||[]):{context:''};
      const saved=await save('projects',{title:incoming?.title||createTitle.trim()||text(topic?.data.title)||'未命名创作',body:incoming?.body||'',...(incoming?.typography?{typography:normalizeWechatTypography(incoming.typography)}:{}),topicId:topic?.id||'',...materialPack,accountIds:topic?.data.accountIds||[],status:'draft',messages:[],history:[]});
      refs.current.set(saved.id,saved);await refresh();if(registerLeaveGuard)destination=saved.id;else activateEditor(saved.id);setCreating(false);leaveState.current.dialogOpen=false;setCreateTitle('');setCreateTopic('');notify('创作项目已建立，资料与来源已保留。');
      });
      if(destination)navigate('create',destination);
    }catch(e){notify((e as Error).message);}
  }
  async function createVariant(){
    if(materialsBusy)return;
    let destination='';
    try{
      if(!projectId)return;
      if(contextDirty)throw new Error('请先保存资料包，再创建平台版本，以便记录准确的来源。');
      await runEditorTransition(async()=>{
      const origin=await leaveState.current.persist('创建平台稿前保存');if(!origin)return;
      const response=await api('records/projects/'+encodeURIComponent(projectId)),source=response.item as WBRecord;
      if(!source)throw new Error('未能读取来源项目。');refs.current.set(source.id,source);
      const inherited=variantId?await compareSourceBaseline(origin.data.sourceBaseline,source):null;
      const sourceBaseline=variantId?(inherited?.baseline||null):await createSourceBaseline(origin);
      const editorImport=inheritImportedMaterials(origin,source);
      const saved=await save('variants',{projectId,platform,title:origin.data.title,body:origin.data.body,accountId,status:'draft',theme,summary:'',cover:'',history:[],sourceBaseline,...editorTypographyPatch({},origin.data.typography),...(platform==='wordpress'?{categories:wordpressCategories(categories)}:{}),...(editorImport?{editorImport}:{}),derivedFrom:{kind:origin.kind,id:origin.id,revision:origin.revision}});refs.current.set(saved.id,saved);await refresh();if(registerLeaveGuard)destination=saved.id;else activateEditor(projectId,saved.id);notify(variantId?'平台版本已复制，并保留原稿的资料基线状态与排版设置。':'平台版本已创建，项目源稿与资料基线已记录。');
      });
      if(destination)navigate('create',destination);
    }catch(e){notify((e as Error).message);}
  }
  async function patchProject(patch:Record<string,unknown>){
    const task=async()=>{const source=refs.current.get(projectId);if(!source)throw new Error('请先选择创作项目。');const saved=await save('projects',withBoundedDraftHistory({...source.data,...patch},asHistory(source.data.history)),source);refs.current.set(projectId,saved);await refresh();return saved;};
    const result=queue.current.then(task,task);queue.current=result.catch(()=>{});return result;
  }
  async function confirmImportedMaterials(note:string,snapshot?:DerivedReviewSnapshot){
    if(canvasBlockedRef.current)throw new Error('请先应用或取消写作画布中的当前块。');
    const currentImport=refs.current.get(variantId||projectId)?.data.editorImport;
    if(!snapshot&&((currentImport&&typeof currentImport==='object'&&(currentImport as Record<string,unknown>).derivedReviewRequired===true)||(!!refs.current.get(variantId||projectId)?.data.xRender&&!(currentImport&&typeof currentImport==='object'&&(currentImport as Record<string,unknown>).requiresMaterials===true))))throw new Error('请重新核对当前正文和派生图片后确认。');
    if(snapshot){
      if(xRenderInFlight.current||materialsBusy||baselineBusy||dirty||!ownerId||!variantId||snapshot.id!==variantId)throw new Error('请先保存当前平台稿，再重新核对并确认。');
      const expectedOwner=ownerId;
      const guard=()=>{const item=refs.current.get(snapshot.id);if(canvasBlockedRef.current||!mounted.current||currentEditorId.current!==snapshot.id||currentDraft.current.ownerId!==expectedOwner||currentDraft.current.body!==snapshot.body||!item||item.revision!==snapshot.revision||JSON.stringify([item.id,item.revision,currentDraft.current.body,item.data.xRender??null])!==snapshot.signature)throw new Error('正文、派生图片或修订已变化，请重新核对。');};
      xRenderInFlight.current=true;setMaterialsBusy(true);
      try{guard();const bodySha256=await sha256(snapshot.body);guard();const xRenderSha256=await sha256(canonical(snapshot.xRender));guard();let response;try{response=await api('x-render-review',{method:'POST',headers:{'X-Workbench-Expected-Owner':expectedOwner},body:JSON.stringify({variantId:snapshot.id,revision:snapshot.revision,bodySha256,xRenderSha256,confirmed:true,note})});}catch{throw new Error('复核结果未能确认，请刷新稿件核对后再操作。');}guard();const saved=response.item as WBRecord;if(!saved||saved.id!==snapshot.id||saved.revision!==snapshot.revision+1)throw new Error('复核结果无法确认，请刷新稿件核对。');refs.current.set(saved.id,saved);await refresh();notify('已记录当前正文和派生图片的人工复核。');}
      finally{xRenderInFlight.current=false;if(mounted.current)setMaterialsBusy(false);}return;
    }
    if(materialsBusy||baselineBusy)return;setMaterialsBusy(true);
    try{
      const saved=await persist('人工复核迁入素材前版本');if(!saved)throw new Error('请先选择并保存当前稿件。');
      const task=async()=>{const current=refs.current.get(saved.id);if(!current||current.revision!==saved.revision)throw new Error('保存后文稿又发生变化，请重新核对当前版本。');const editorImport=acknowledgeImportedMaterials(current,{confirmed:true,note}),updated=await save(current.kind,{editorImport},current);refs.current.set(updated.id,updated);await refresh();return updated;};
      const result=queue.current.then(task,task);queue.current=result.catch(()=>{});await result;notify('已记录当前稿件的人工素材复核，原始缺失证据和迁移边界保留。');
    }finally{setMaterialsBusy(false);}
  }
  async function saveContext(){
    if(!variantId&&dirty)await persist('保存资料包前版本');
    await patchProject({context:contextText});setContextSaved(contextText);notify('资料包已保存，相关平台版本会显示来源变化。');
  }
  const leaveState=useRef({id:'',signature:'',dirty:false,contextDirty:false,blocking:'',dialogOpen:false,compareOpen:false,persist:async(_reason:string)=>null as WBRecord|null,saveContext:async()=>{}});
  leaveState.current={id:variantId||projectId,signature:editorSignature(title,body,{id:variantId||projectId,platform,theme,accountId,summary,cover,slug,tags,categories,mediaAssets,typography,sourceAccountId,contextText}),dirty,contextDirty,blocking:baselineBusy?'正在处理资料基线，请完成后再离开。':materialsBusy?'正在核对素材，请完成后再离开。':uploading?'图片正在上传，请完成后再离开。':'',dialogOpen:!!(historyOpen||baselineReview||creating||imageOpen||compareOpen),compareOpen,persist,saveContext};
  const flushCurrentDraft=useCallback(async()=>{
    await flushStableDraft({snapshot:()=>leaveState.current.signature,flush:async()=>{
      await queue.current;
      let state=leaveState.current;if(canvasBlockedRef.current)throw new Error('请先应用或取消写作画布中的当前块。');if(state.blocking)throw new Error(state.blocking);
      if(state.id&&loaded.current!==state.id)throw new Error('当前稿件仍在载入，请稍候再离开。');
      if(state.id&&state.id!==currentEditorId.current)throw new Error('文稿正在切换，请稍候再离开。');
      if(state.contextDirty)await state.saveContext();
      await queue.current;state=leaveState.current;
      if(state.id&&state.id!==currentEditorId.current)throw new Error('文稿已切换，请重新核对保存后再离开。');
      if(state.dirty)await state.persist('离开创作前保存');
      await queue.current;
    }});
  },[]);
  useEffect(()=>registerLeaveGuard?.(async()=>{if(xRenderInFlight.current)throw new Error('正在处理 X 文章图片，请完成后再离开。');if(leaveState.current.dialogOpen)throw new Error(leaveState.current.compareOpen?'请先关闭平台对比，返回编辑后再离开。':'请先完成或关闭当前创作对话框，再离开。');if(editorTransition.current)await editorTransition.current;await flushCurrentDraft();if(leaveState.current.dialogOpen)throw new Error('创作对话框已变化，请先核对后再离开。');}),[registerLeaveGuard,flushCurrentDraft]);
  function activateEditor(nextProject:string,nextVariant=''){
    const record=refs.current.get(nextVariant||nextProject),source=refs.current.get(nextProject);if(!record||!source)throw new Error('目标文稿尚未载入，请刷新后重试。');
    currentEditorId.current=record.id;setProjectId(nextProject);setVariantId(nextVariant);loadCurrent(record,source);
  }
  async function runEditorTransition(action:()=>Promise<void>){
    if(editorTransition.current)return editorTransition.current;
    const pending=flushCurrentDraft().then(action);editorTransition.current=pending;setSwitching(true);
    try{await pending;}finally{if(editorTransition.current===pending)editorTransition.current=null;if(mounted.current)setSwitching(false);}
  }
  async function openBaselineReview(){
    if(!variantId||baselineBusy)return;
    if(canvasBlockedRef.current){notify('请先应用或取消写作画布中的当前块。');return;}
    const expectedId=variantId,expectedOwner=ownerId;
    const guard=()=>{if(canvasBlockedRef.current||!mounted.current||currentEditorId.current!==expectedId||currentDraft.current.ownerId!==expectedOwner)throw new Error('文稿或画布编辑已变化，请重新核对。');};
    if(contextDirty){notify('请先保存资料包，再查看已保存来源与平台稿的差异。');return;}
    setBaselineBusy(true);setBaselineError('');setRebuildConsent(false);
    try{
      if(dirty)await persist('查看来源差异前版本');else await queue.current;guard();
      const [sourceResponse,variantResponse]=await Promise.all([api('records/projects/'+encodeURIComponent(projectId)),api('records/variants/'+encodeURIComponent(variantId))]);
      guard();
      const source=sourceResponse.item as WBRecord,current=variantResponse.item as WBRecord;
      if(!source||!current)throw new Error('未能读取最新项目与平台稿，请重试。');
      const comparison=await compareSourceBaseline(current.data.sourceBaseline,source);guard();
      refs.current.set(source.id,source);refs.current.set(current.id,current);loadCurrent(current);
      setBaselineReview({source,variant:current,comparison});
    }catch(e){notify((e as Error).message);}finally{setBaselineBusy(false);}
  }
  async function confirmBaseline(mode:'accept'|'rebuild'){
    if(!baselineReview||baselineBusy||(mode==='rebuild'&&!rebuildConsent))return;
    if(canvasBlockedRef.current){setBaselineError('请先应用或取消写作画布中的当前块。');return;}
    const expectedId=variantId,expectedOwner=ownerId;
    const guard=()=>{if(canvasBlockedRef.current||!mounted.current||currentEditorId.current!==expectedId||currentDraft.current.ownerId!==expectedOwner)throw new Error('文稿或画布编辑已变化，请重新核对。');};
    setBaselineBusy(true);setBaselineError('');
    try{
      const [sourceResponse,variantResponse]=await Promise.all([api('records/projects/'+encodeURIComponent(baselineReview.source.id)),api('records/variants/'+encodeURIComponent(baselineReview.variant.id))]);
      guard();
      const source=sourceResponse.item as WBRecord,current=variantResponse.item as WBRecord;
      if(!source||!current)throw new Error('未能复核最新文稿，请重试。');
      const comparison=await compareSourceBaseline(current.data.sourceBaseline,source);guard();
      if(comparison.currentFingerprint!==baselineReview.comparison.currentFingerprint||current.revision!==baselineReview.variant.revision){
        refs.current.set(source.id,source);refs.current.set(current.id,current);loadCurrent(current);setBaselineReview({source,variant:current,comparison});setRebuildConsent(false);
        throw new Error('资料或平台稿在查看期间已更新。下方已载入最新版本，请重新核对后采用。');
      }
      const data=await applySourceBaseline(current.data,source,mode);guard();if(mode==='rebuild'){const editorImport=inheritImportedMaterials(source);if(editorImport)data.editorImport=editorImport;}const saved=await save('variants',data,current);guard();
      refs.current.set(source.id,source);refs.current.set(saved.id,saved);loadCurrent(saved);setBaselineReview(null);await refresh();notify(mode==='accept'?'新的资料基线已采用，平台独立标题与正文已保留。':'已按当前源稿重建标题和正文，原稿可从版本历史恢复。');
    }catch(e){setBaselineError((e as Error).message);}finally{setBaselineBusy(false);}
  }
  async function openHistory(){
    try{if(canvasBlockedRef.current)throw new Error('请先应用或取消写作画布中的当前块。');if(dirty)await persist('查看历史前版本');if(canvasBlockedRef.current)throw new Error('请先应用或取消写作画布中的当前块。');setHistoryOpen(true);}catch(e){notify((e as Error).message);}
  }
  useEffect(()=>{
    if(!historyOpen||!active)return;
    let alive=true;setHistoryLoading(true);setHistoryError('');setServerHistory([]);
    api('records/'+active.kind+'/'+encodeURIComponent(active.id)+'/history').then(response=>{
      if(!alive)return;
      setServerHistory((Array.isArray(response.items)?response.items:[]).filter((row:any)=>row?.data&&typeof row.data.body==='string').map((row:any)=>({id:'server:'+row.revision,title:text(row.data.title),body:row.data.body,...historyTypographyFields(row.data),at:text(row.createdAt)||active.updatedAt,reason:'服务器修订 '+row.revision})));
    }).catch(e=>{if(alive)setHistoryError((e as Error).message);}).finally(()=>{if(alive)setHistoryLoading(false);});
    return()=>{alive=false;};
  },[historyOpen,active?.id,active?.revision]);
  async function sendAI(event:React.FormEvent){
    event.preventDefault();if(!chatInput.trim()||generating)return;if(xRenderInFlight.current){setChatError('正在生成 X 文章图片，请完成后再发送。');return;}
    if(!modelId){setChatError('尚未配置模型，请先到设置中添加创作模型。');return;}
    const targetId=variantId||projectId,prompt=chatInput.trim(),next=[...messages,{role:'user' as const,content:prompt,at:new Date().toISOString()}];setGenerating(true);setChatError('');
    try{
      await persist();await patchProject({messages:next});if(currentEditorId.current===targetId){setMessages(next);setChatInput('');}
      const response=await api('ai',{method:'POST',body:JSON.stringify({projectId,modelId,accountId:variantId?accountId:sourceAccountId,messages:next,context:{materials:contextText,currentDraft:{title,body,platform:variantId?platform:'source'},projectId},instruction:variantId?`当前目标平台：${platforms.find(x=>x.id===platform)?.name||platform}。当前稿件标题：${title}\n正文：\n${body}`:`当前稿件标题：${title}\n正文：\n${body}`})});
      const reply=text(response.content)||text(response.text)||text(response.reply)||text(response.message?.content)||text(response.message)||text(response.choices?.[0]?.message?.content);
      if(!reply)throw new Error('模型没有返回可用的文字内容。');
      const completed=[...next,{role:'assistant' as const,content:reply,at:new Date().toISOString()}];await patchProject({messages:completed});
      if(!mounted.current||leavePending.current||currentEditorId.current!==targetId){notify('AI 回复已保存到原项目，切回后可查看和采用。');return;}
      setMessages(completed);setAiCandidate({id:crypto.randomUUID(),base:body,proposal:reply});
    }catch(e){if(currentEditorId.current===targetId)setChatError((e as Error).message);else notify('原项目的 AI 请求失败：'+(e as Error).message);}finally{setGenerating(false);}
  }
  function currentExportHTML(){
    if(typographyError)throw new Error(typographyError);
    const target=variantId?platform:'wordpress',current=formatPlatform({title,body,platform:target,theme,cover,summary,typography});
    const checked=safeDisplayPreview(current.html,body,target);if(checked.error)throw new Error(checked.error);
    return checked.html;
  }
  function exportHTML(){try{download((title||'文稿')+'.html',htmlDocument(title,currentExportHTML()),'text/html;charset=utf-8');}catch(error){notify(error instanceof Error?error.message:'正文无法导出，请检查格式。');}}
  async function copyHTML(){
    let html:string;try{html=currentExportHTML();}catch(error){notify(error instanceof Error?error.message:'正文无法复制，请检查格式。');return;}
    try{
      if(navigator.clipboard?.write&&typeof ClipboardItem!=='undefined')await navigator.clipboard.write([new ClipboardItem({'text/html':new Blob([html],{type:'text/html'}),'text/plain':new Blob([body],{type:'text/plain'})})]);
      else await navigator.clipboard.writeText(html);
      notify(platform==='wechat'?'公众号排版 HTML 已复制；图片仍需通过发布连接器转存。':'正文 HTML 已复制。');
    }catch{notify('浏览器未允许复制，请使用导出 HTML。');}
  }
  function insert(before:string,after=''){
    if(after)editor.current?.inline(before,after);else editor.current?.insert(before);
  }
  async function uploadLocalImages(incoming:File[],target:'body'|'cover'='body',position?:number|null){
    if(imageUploadInFlight.current){notify('已有图片正在上传，本次图片未处理，请稍后重试。');return;}
    if(!ownerId){notify('当前账号尚未确认，请重新登录后上传图片。');return;}
    if(!incoming.length)return;
    const expectedId=currentEditorId.current,expectedOwner=ownerId,expectedEditor=editor.current;
    const isAttachment=!!variantId&&['x_post','x_thread'].includes(platform);
    const anchor=target==='body'&&!isAttachment?expectedEditor?.createInsertionAnchor(position)??null:null;
    const current=()=>mounted.current&&currentEditorId.current===expectedId&&currentDraft.current.ownerId===expectedOwner&&editor.current===expectedEditor;
    const results:Array<{name:string;status:string}>=[];
    const show=()=>{if(current())setImageUploadResults([...results]);};
    let unavailable=target==='body'&&!isAttachment&&!anchor,stopped=false,saved=0;
    imageUploadInFlight.current=true;setUploading(true);setImageUploadResults([]);
    try{
      for(let index=0;index<incoming.length;index++){
        const item=incoming[index];
        if(!current()){stopped=true;break;}
        if(index>=20||(target==='cover'&&index>0)){results.push({name:item.name,status:target==='cover'?'未处理：封面每次只支持一张':'未处理：每次最多 20 张'});show();continue;}
        if(!['image/png','image/jpeg','image/webp','image/gif'].includes(item.type)||item.size>10*1024*1024){results.push({name:item.name,status:'未处理：仅支持 10 MB 以内的 PNG、JPEG、WebP 或 GIF'});show();continue;}
        let response:Response,payload:any;
        try{
          response=await fetch('/api/workbench/assets',{method:'POST',headers:{'content-type':item.type,'x-file-name':encodeURIComponent(item.name),'x-workbench-expected-owner':expectedOwner},body:item});
          if(!response.ok){if(response.status>=500)throw Error('服务返回异常');payload=await response.json().catch(()=>({}));results.push({name:item.name,status:'未保存：'+(typeof payload.error==='string'?payload.error:'上传被拒绝')});show();continue;}
          payload=await response.json();
          if(!text(payload.item?.data?.url).startsWith('/api/workbench/assets/'))throw Error('服务未返回有效素材引用');
        }catch{
          results.push({name:item.name,status:'结果待核对：请先查看素材库，未自动重试'});stopped=true;show();break;
        }
        saved++;const url=text(payload.item.data.url);
        if(!current()){results.push({name:item.name,status:'已上传，请回原账号核对素材库'});stopped=true;break;}
        if(target==='cover')setCover(url);
        else if(isAttachment)setMediaAssets(previous=>[...new Set([...previous,url])]);
        else if(!unavailable&&anchor&&expectedEditor?.insertAtAnchor(anchor,`![${item.name.replace(/[\[\]\\\r\n]/g,' ')}](${url})`)){}
        else unavailable=true;
        results.push({name:item.name,status:unavailable?'已保存，插入位置不可用，请从素材库手动插入':target==='cover'?'已保存并设置封面':isAttachment?'已保存并添加附件':'已保存并插入正文'});show();
      }
      if(stopped){for(let i=results.length;i<incoming.length;i++)results.push({name:incoming[i].name,status:'未处理：前一请求未确认或稿件已变化'});show();}
      let refreshFailed=false;if(saved&&current())try{await refresh();}catch{refreshFailed=true;}
      if(current()){setImageOpen(false);show();notify((stopped?'图片处理已停止，请核对逐项结果。':'图片处理已结束，请查看逐项结果。')+(refreshFailed?' 素材列表刷新失败，请稍后刷新。':''));}
      else if(mounted.current)notify('图片处理期间账号或稿件已变化，未插入当前稿件；请回原账号核对素材库和未处理的图片。');
    }finally{if(anchor)expectedEditor?.releaseInsertionAnchor(anchor);imageUploadInFlight.current=false;if(mounted.current)setUploading(false);}
  }
  async function generateXImages(){
    if(canvasBlockedRef.current){notify('请先应用或取消写作画布中的当前块。');return;}
    if(xRenderInFlight.current)return;
    if(xRendering||materialsBusy||baselineBusy||saving||generating||historyOpen||baselineReview||creating||imageOpen||dirty||!variantId||publicationPlatform(platform)!=='x_article'||!ownerId){notify('请先保存 X 平台稿并等待当前操作完成。');return;}
    xRenderInFlight.current=true;
    const id=variantId,sourceBody=body,expectedOwner=ownerId;let uploaded=0,uploadAttempts=0,associationAttempted=false;
    setMaterialsBusy(true);setXRendering(true);
    try{
      const task=async()=>{
        const record=refs.current.get(id);if(!record||record.kind!=='variants'||publicationPlatform(record.data.platform)!=='x_article'||text(record.data.body)!==sourceBody)throw new Error('当前已保存正文与编辑内容不一致，请先保存并重试。');
        const guard=()=>{if(!mounted.current||currentEditorId.current!==id||currentDraft.current.body!==sourceBody||currentDraft.current.ownerId!==expectedOwner||refs.current.get(id)?.revision!==record.revision)throw new Error('稿件、账号或正文在生成期间已变化，请重新核对。');};
        const result=await generateXRender(sourceBody,convert(sourceBody),renderXNode,async(part,digest)=>{
          uploadAttempts++;const response=await fetch('/api/workbench/assets',{method:'POST',headers:{'content-type':'image/png','x-file-name':encodeURIComponent(part.filename),'X-Workbench-Expected-Owner':expectedOwner},body:part.blob});
          const payload=await response.json().catch(()=>({}));if(!response.ok)throw new Error(payload.error||'生成图片保存失败。');
          const asset=payload.item;if(!asset||typeof asset.id!=='string'||asset.data?.sha256!==digest)throw new Error('素材服务返回的图片校验值不一致。');uploaded++;return {id:asset.id,sha256:digest};
        },guard);
        guard();associationAttempted=true;const saved=await save('variants',{xRender:result},record,undefined,expectedOwner);
        if(!saved||saved.id!==id)throw new Error('服务器未返回更新后的平台稿。');if(mounted.current&&currentEditorId.current===id&&currentDraft.current.ownerId===expectedOwner){refs.current.set(id,saved);await refresh();}return saved;
      };
      const result=queue.current.then(task,task);queue.current=result.catch(()=>{});await result;
      notify('代码和表格图片已保存并关联当前 X 稿；Markdown 正文未改动。');
    }catch(cause){const message=cause instanceof Error?cause.message:'图片生成失败。';notify(message+(associationAttempted?' 图片关联结果需刷新稿件核对。':uploadAttempts>uploaded?` 已确认上传 ${uploaded} 张；其余上传结果不确定，图片可能保留在私有素材库。`:uploaded?` 已上传 ${uploaded} 张图片保留在私有素材库。`:''));}
    finally{xRenderInFlight.current=false;if(mounted.current){setMaterialsBusy(false);setXRendering(false);}}
  }
  async function importFile(event:React.ChangeEvent<HTMLInputElement>){
    const incoming=event.target.files?.[0];if(!incoming)return;
    try{
      if(incoming.size>5*1024*1024)throw new Error('正文文件请保持在 5 MiB 以内。');
      const source=await incoming.text();let imported:{title:string;body:string;typography?:WechatTypography}={title:incoming.name.replace(/\.[^.]+$/,''),body:source};
      if(incoming.name.endsWith('.json')){const parsed=JSON.parse(source),item=parsed.article||parsed;if(typeof item.body!=='string')throw new Error('JSON 需要包含正文 body 字段。');const incomingTypography=normalizeWechatTypography(item.typography);imported={title:text(item.title)||imported.title,body:item.body,...(incomingTypography?{typography:incomingTypography}:{})};}
      await createProject(imported);
    }catch(e){notify((e as Error).message);}finally{event.target.value='';}
  }
  const visibleProjects=projects.filter(x=>(showArchived?x.data.status==='archived':x.data.status!=='archived')&&text(x.data.title).toLowerCase().includes(query.toLowerCase()));
  function exportJSON(){try{if(typographyError)throw new Error(typographyError);download((title||'文稿')+'.json',JSON.stringify({schemaVersion:'reader.platform.v1',title,body,platform:variantId?platform:'source',projectId,accountId:variantId?accountId:sourceAccountId,theme,summary,cover,slug,mediaAssets,...editorTypographyPatch({},typography),tags:tags.split(/[,，]/).map(value=>value.trim()).filter(Boolean),categories:wordpressCategories(categories),conversion:formatted?.conversion,request:formatted?.request,issues:formatted?.issues},null,2));}catch(cause){notify(cause instanceof Error?cause.message:'导出分类字段失败，请检查输入。');}}
  async function preparePortableExport(){
    if(contextDirty)await saveContext();
    if(dirty)await persist('导出便携包前版本');else await queue.current;
    const record=refs.current.get(variantId||projectId),source=refs.current.get(projectId);if(!record||!source)return null;
    return {projectId:source.id,...(variantId?{variantId:record.id}:{}),revision:record.revision,projectRevision:source.revision};
  }
  const displayPreview=useMemo(()=>formatted?safeDisplayPreview(formatted.html,body,variantId?platform:'wordpress'):{html:'',error:''},[formatted,body,variantId,platform]);
  const firstWechatHeading=variantId&&platform==='wechat'?body.match(/^(?:[ \t]*\r?\n)* {0,3}#(?!#)[ \t]+([^\r\n]+)(?:\r?\n|$)/):null;
  const issues=displayPreview.error?[...(formatted?.issues||[]),{severity:'error' as const,message:displayPreview.error}]:formatted?.issues||[],platformName=platforms.find(x=>x.id===platform)?.name||platform;
  const projectContext=useMemo(()=>contextText.split(/\n/).filter(x=>/^https?:\/\//.test(x.trim())),[contextText]);
  function reviewAI(proposal:string){setAiCandidate({id:crypto.randomUUID(),base:body,proposal});}
  function adoptAI(nextBody:string){
    if(canvasBlockedRef.current){notify('请先应用或取消写作画布中的当前块。');return;}
    if(leavePending.current||xRenderInFlight.current){notify('正在保存文稿或生成图片，请稍后再采用修改。');return;}
    if(!aiCandidate)return;
    if(body!==aiCandidate.base||!editor.current?.replaceDocument(aiCandidate.base,nextBody)){notify('正文在预览后已有变化，请先重新对照。');return;}
    if(nextBody===aiCandidate.proposal)setAiCandidate(null);else setAiCandidate({...aiCandidate,id:crypto.randomUUID(),base:nextBody});
    notify('已采用所选修改，可用正文工具栏撤销；未选原文已保留。');
  }
  function insertAI(fragment:string){
    if(canvasBlockedRef.current||editorMode==='canvas'){notify('请先完成画布块编辑，再切换到源码模式选择插入位置。');return;}
    if(leavePending.current||xRenderInFlight.current){notify('正在保存文稿或生成图片，请稍后再插入内容。');return;}
    if(!aiCandidate||body!==aiCandidate.base||!editor.current){notify('正文在预览后已有变化，请先重新对照。');return;}
    editor.current.insert(fragment);setAiCandidate(null);notify('已插入选取的提案内容，可用正文工具栏撤销。');
  }
  const activeBaseline=variantId?baselineStates[variantId]:undefined;
  const affectedVariants=liveVariants.filter(item=>baselineStates[item.id]?.status==='changed');
  const baselineLabels={missing:'待建立资料基线',invalid:'资料基线需重建',current:'与已保存资料一致',changed:'项目资料或源稿已更新'};
  const sourceFieldLabels:Record<keyof SourceSnapshot,string>={title:'项目标题',body:'项目正文',context:'公共资料包'};
  const historyVersions=useMemo(()=>{
    const seen=new Set([editorVersionSignature({title:text(active?.data.title),body:text(active?.data.body),...historyTypographyFields(active?.data||{})})]);
    return [...serverHistory,...asHistory(active?.data.history).slice().reverse()].filter(version=>{const key=editorVersionSignature(version);if(seen.has(key))return false;seen.add(key);return true;});
  },[serverHistory,active?.data.title,active?.data.body,active?.data.typography,active?.data.history]);
  const resolvedTypography=resolveWechatTypography(typography);
  function changeTypography(patch:WechatTypography){try{setTypography(normalizeWechatTypography({...typography,...patch}));setTypographyError('');}catch(cause){notify((cause as Error).message);}}
  async function restoreVersion(version:Version){
    if(leavePending.current)throw new Error('正在保存文稿，请稍后再恢复版本。');
    const nextTypography=restoredEditorTypography(version,typography),fields=historyTypographyFields(version);
    await persist('恢复历史前版本',{title:version.title,body:version.body,...fields});setTitle(version.title);setBody(version.body);setTypography(nextTypography);setHistoryOpen(false);
    notify(Object.prototype.hasOwnProperty.call(fields,'typography')?'历史标题、正文与已记录排版已恢复，资料基线和目标账号保持当前。':'历史标题和正文已恢复；此修订未记录有效排版，继续使用当前设置。');
  }

  return <div className="wb-page wb-creation" inert={leaving||switching?true:undefined}>
    <div className="wb-page-heading"><div><p>把选题资料、讨论过程和各平台稿件放在同一个项目中。</p></div><div className="wb-actions"><input ref={file} type="file" accept=".md,.markdown,.txt,.json" hidden onChange={importFile}/><button type="button" onClick={()=>file.current?.click()}>导入正文</button><button type="button" className="primary" onClick={()=>setCreating(true)}>新建创作</button></div></div>
    <div className="wb-creation-focus-controls" role="group" aria-label="创作栏布局">{project&&<button type="button" className="wb-button wb-jump-editor" onClick={()=>document.getElementById('wb-editor-start')?.scrollIntoView({block:'start'})}>跳到正文编辑</button>}<button type="button" className="wb-button" aria-expanded={!contextCollapsed} aria-controls="wb-creation-reference-panel" onClick={()=>setContextCollapsed(value=>!value)}>{contextCollapsed?'展开资料栏':'收起资料栏'}</button><button type="button" className="wb-button" aria-expanded={!assistantCollapsed} aria-controls="wb-creation-assistant-panel" onClick={()=>setAssistantCollapsed(value=>!value)}>{assistantCollapsed?'展开AI对话栏':'收起AI对话栏'}</button><button type="button" className="wb-text-button" onClick={()=>{const collapsed=!(contextCollapsed&&assistantCollapsed);setContextCollapsed(collapsed);setAssistantCollapsed(collapsed);}}>{contextCollapsed&&assistantCollapsed?'返回完整创作布局':'专注正文'}</button></div>
    <div className={'wb-creation-layout '+(contextCollapsed?'is-context-collapsed ':'')+(assistantCollapsed?'is-assistant-collapsed':'')}>
      <aside className="wb-project-list" id="wb-creation-reference-panel" hidden={contextCollapsed}><Panel title="创作项目" action={<button type="button" onClick={()=>setShowArchived(x=>!x)}>{showArchived?'进行中':'归档'}</button>}><input aria-label="搜索创作项目" placeholder="搜索项目" value={query} onChange={e=>setQuery(e.target.value)}/><div className="wb-list">{visibleProjects.map(item=><button type="button" key={item.id} className={'wb-list-item '+(item.id===projectId?'selected':'')} onClick={()=>switchEditor(item.id)}><strong>{text(item.data.title)||'未命名创作'}</strong><small>{new Date(item.updatedAt).toLocaleDateString('zh-CN')} · {variants.filter(x=>x.data.projectId===item.id).length} 个平台版本</small></button>)}</div>{!visibleProjects.length&&<Empty title={showArchived?'暂无归档项目':'还没有创作项目'}>从选题中心开始，或直接新建创作。</Empty>}</Panel>
      {project&&<Panel title="选题资料包"><Field label="上下文与参考材料"><textarea rows={8} value={contextText} disabled={baselineBusy} onChange={e=>setContextText(e.target.value)} placeholder="补充真实材料、来源链接、表达要求与账号定位"/></Field><p className="wb-source-context-state">{contextDirty?'资料包有未保存修改；保存后会检查各平台稿的来源变化。':'此资料包由项目内所有平台版本共享。'}</p>{projectContext.length>0&&<div className="wb-source-links">{projectContext.map((url,i)=><a key={i} href={url.trim()} target="_blank" rel="noreferrer">参考来源 {i+1} ↗</a>)}</div>}<button type="button" disabled={baselineBusy||saving} onClick={()=>saveContext().catch(e=>notify(e.message))}>保存资料包</button>{project.data.topicId&&<button type="button" onClick={()=>navigate('topics',project.data.topicId)}>查看原选题</button>}</Panel>}</aside>
      {!project?<Panel><Empty title="选择一个创作项目">从资讯与选题带入上下文，也可以导入已有稿件。</Empty></Panel>:<>
      <section className="wb-writing-area" inert={baselineBusy||materialsBusy?true:undefined}><Panel title={variantId?platformName+' · 平台稿件':'项目源稿'} action={<div className="wb-actions"><Tag tone={error?'danger':dirty||canvasBlocked?'pending':'good'}>{saving?'保存中…':error?'保存受阻':canvasBlocked?'块编辑未应用':dirty?'未保存':'已保存'}</Tag><button type="button" disabled={saving||canvasBlocked} onClick={()=>persist().then(()=>notify('文稿已保存。')).catch(e=>notify(e.message))}>保存</button><button type="button" disabled={canvasBlocked} onClick={openHistory}>版本历史</button></div>}>
        {error&&<div role="alert" className="wb-alert danger"><p>{error}</p><button type="button" disabled={canvasBlocked} onClick={()=>reloadCurrent().catch(e=>notify(e.message))}>导出当前稿并载入服务器版本</button></div>}
        <ImportedMaterialsNotice record={active} busy={saving||materialsBusy||baselineBusy||canvasBlocked} reviewContext={{body,xRender:active?.data.xRender,canConfirm:!!variantId&&!dirty&&!!ownerId&&!canvasBlocked&&body===text(active?.data.body)}} onConfirm={confirmImportedMaterials} onOpenAssets={()=>{setImageTarget('body');setImageOpen(true);}}/>
        <div className="wb-version-tabs"><button type="button" className={!variantId?'selected':''} onClick={()=>switchEditor(projectId)}>项目源稿</button>{liveVariants.map(item=><button type="button" key={item.id} className={variantId===item.id?'selected':''} onClick={()=>switchEditor(projectId,item.id)}>{platforms.find(x=>x.id===item.data.platform)?.name||item.data.platform}{!baselineChecking&&baselineStates[item.id]?.status!=='current'&&<span className="wb-source-tab-note">{baselineStates[item.id]?.status==='changed'?'来源更新':baselineStates[item.id]?'待建基线':'待检查'}</span>}</button>)}<button ref={compareButton} type="button" disabled={!liveVariants.length||saving||baselineBusy||materialsBusy||xRendering||canvasBlocked} onPointerDown={event=>event.preventDefault()} onClick={()=>{compareOpening.current=true;setCompareOpen(true);}}>平台对比</button></div>
        {baselineCheckError&&<p className="wb-alert danger" role="alert">资料基线检查受阻：{baselineCheckError}</p>}
        {variantId?<section className="wb-source-baseline" aria-label="平台稿来源基线"><div><h3>公共资料与项目源稿</h3><p>{activeBaseline?.baseline?`采用于 ${new Date(activeBaseline.baseline.capturedAt).toLocaleString('zh-CN')} · 项目修订 ${activeBaseline.baseline.projectRevision}`:'此平台稿尚无可核验的来源快照，不能还原最初派生时的资料。'}</p>{contextDirty&&<p>请先保存左侧资料包，再核对已保存来源。</p>}</div><Tag tone={activeBaseline?.status==='current'?'good':'pending'}>{baselineChecking?'正在核对…':activeBaseline?baselineLabels[activeBaseline.status]:'等待核对'}</Tag><button type="button" disabled={baselineChecking||baselineBusy||contextDirty||canvasBlocked} onClick={openBaselineReview}>{activeBaseline?.status==='current'?'查看资料基线':'查看差异并处理'}</button></section>:affectedVariants.length>0&&<section className="wb-source-baseline" aria-label="受来源变化影响的平台稿"><div><h3>{affectedVariants.length} 个平台稿需要核对来源变化</h3><p>公共标题、正文或资料已更新。平台稿的独立内容保持原样，可逐个查看差异后采用。</p></div><button type="button" onClick={()=>switchEditor(projectId,affectedVariants[0].id)}>查看受影响平台稿</button></section>}
        <Field label="稿件标题"><input value={title} onChange={e=>setTitle(e.target.value)} onBlur={event=>{if(dirty&&!compareOpening.current&&event.relatedTarget!==compareButton.current)persist('离开标题前保存').catch(()=>{});}} placeholder="填写标题"/></Field>
        {firstWechatHeading&&<div className="wb-notice"><p>正文以一级标题开头，公众号标题与正文中可能重复。可选择将正文首个标题用作稿件标题，并从正文移除；项目源稿不会改变。</p><button type="button" disabled={canvasBlocked||saving||switching} onClick={()=>{const heading=formatPlatform({title:'',body:firstWechatHeading[1].replace(/[ \t]+#+[ \t]*$/,''),platform:'wordpress'}).html;const plain=new window.DOMParser().parseFromString(heading,'text/html').body.textContent?.trim();if(!plain){notify('无法识别标题，请手动编辑。');return;}setTitle(plain);setBody(body.slice(firstWechatHeading[0].length).replace(/^[ \t]*\r?\n/,''));}}>用正文标题作为稿件标题</button></div>}
        {typographyError&&<div role="alert" className="wb-alert danger"><p>{typographyError}</p><button type="button" onClick={()=>{setTypography(undefined);setTypographyError('');setError('');setSavedSig('');}}>明确重置为默认排版</button></div>}
        <details className="wb-editor-settings" open={editorSettingsOpen} onToggle={event=>setEditorSettingsOpen(event.currentTarget.open)}><summary>账号、平台与排版设置 <span>{variantId?platformName:'项目源稿'}</span></summary>
        <div className="wb-creation-account"><Field label={variantId?"AI使用当前平台稿目标账号":"本次创作账号（用于AI定位与风格）"}>{variantId?<p className="wb-muted">{accounts.find(item=>item.id===accountId)?.data.name||(accountId?"账号未载入或不可用":"未选择目标账号")} · 在下方目标账号中调整</p>:<select value={sourceAccountId} onChange={event=>setSourceAccountId(event.target.value)}><option value="">不附加账号定位</option>{sourceAccountId&&!accounts.some(item=>item.id===sourceAccountId)&&<option value={sourceAccountId}>原账号未载入或已移除，请重新选择</option>}{accounts.map(item=><option key={item.id} value={item.id}>{accountDisplayName(item.data)}{item.data.enabled===false?"（已停用）":""}</option>)}</select>}</Field><p className="wb-muted">按所选账号的定位、表达风格与受众提供写作建议。保存源稿时记住此选择；各平台版本使用自己的目标账号。</p></div>
        <div className="wb-form-grid"><Field label="平台版本"><select aria-label="新版本目标平台" value={platform} onChange={e=>setPlatform(e.target.value)} disabled={!!variantId}>{platforms.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><button type="button" disabled={saving} onClick={createVariant}>从当前正文创建平台版本</button></div>
        {(platform==='wechat'||typography)&&<fieldset className="wb-typography-controls"><legend>{variantId&&platform==='wechat'?'公众号全局排版':'公众号排版偏好'}</legend><p className="wb-muted">{variantId&&platform==='wechat'?'实时预览、复制 HTML 和新发布任务使用这些设置。':'随源稿或复制版本保留；创建公众号版本后应用到预览。'}正文 Markdown 保持原样。{typography?'已自定义排版。':'沿用默认排版，旧稿保持兼容。'}</p><div className="wb-form-grid"><Field label="正文字体"><select aria-label="公众号正文字体" value={resolvedTypography.fontPreset} onChange={event=>changeTypography({fontPreset:event.target.value as WechatTypography['fontPreset']})}>{wechatFontPresets.map(preset=><option key={preset.id} value={preset.id}>{preset.label}</option>)}</select></Field>{(['size','lineHeight','paragraphGap','letterSpacing'] as const).map(key=>{const labels={size:'正文字号',lineHeight:'行距',paragraphGap:'段落间距',letterSpacing:'字距'},units={size:'px',lineHeight:'倍',paragraphGap:'px',letterSpacing:'px'},limit=wechatTypographyLimits[key];return <Field key={key} label={`${labels[key]} · ${resolvedTypography[key]} ${units[key]}`}><input type="range" aria-label={'公众号'+labels[key]} min={limit.min} max={limit.max} step={limit.step} value={resolvedTypography[key]} onChange={event=>changeTypography({[key]:Number(event.target.value)})}/></Field>;})}</div><button type="button" disabled={!typography&&!typographyError} onClick={()=>{setTypography(undefined);setTypographyError('');}}>恢复默认排版</button></fieldset>}
        {variantId&&<div className="wb-form-grid"><Field label="目标账号"><select value={accountId} onChange={e=>setAccountId(e.target.value)}><option value="">发布时选择账号</option>{accounts.map(item=><option key={item.id} value={item.id}>{accountDisplayName(item.data)}</option>)}</select></Field>{platform==='wechat'&&<Field label="公众号排版"><select value={theme} onChange={e=>setTheme(e.target.value)}>{!isWechatTheme(theme)&&<option value={theme} disabled>未知排版（{theme}）</option>}{wechatThemes.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></Field>}{['wechat','wordpress'].includes(platform)&&<Field label="摘要"><input value={summary} onChange={e=>setSummary(e.target.value)} placeholder="用于平台摘要"/></Field>}{['wechat','x_article','wordpress','manual'].includes(publicationPlatform(platform))&&<Field label="封面素材 ID 或 URL"><input value={cover} onChange={e=>setCover(e.target.value)} placeholder="发布管理会校验和上传"/></Field>}{platform==='wordpress'&&<><Field label="链接标识"><input value={slug} onChange={e=>setSlug(e.target.value)} placeholder="article-slug"/></Field><Field label="标签"><input value={tags} onChange={e=>setTags(e.target.value)} placeholder="逗号分隔"/></Field><Field label="WordPress分类（已有名称或ID）"><input value={categories} onChange={event=>setCategories(event.target.value)} placeholder="例如：AI观察, 12"/><small>使用逗号分隔。发布时由现有WordPress连接器匹配分类名称或使用已有ID；不会在此伪造分类目录。</small></Field></>}</div>}
        {variantId&&platform==='wechat'&&<WechatPresets key={'presets:'+ownerId+':'+variantId} items={store.formatPresets||[]} ownerId={ownerId} theme={theme} typography={typography} onApply={preset=>{if(typographyError)setSavedSig('');setTheme(preset.theme);setTypography(preset.typography||undefined);setTypographyError('');}} refresh={refreshStrict||refresh} notify={notify} coverage={coverage?.formatPresets} loadMore={loadMore}/>}
        </details>
        <div id="wb-editor-start" className="wb-editor-toolbar" aria-label="编辑方式"><button type="button" aria-pressed={editorMode==='source'} disabled={canvasBlocked} onClick={()=>setEditorMode('source')}>Markdown 源码</button><button type="button" aria-pressed={editorMode==='canvas'} disabled={canvasBlocked} onClick={()=>setEditorMode('canvas')}>写作画布</button><button type="button" title="撤销" disabled={canvasBlocked} onClick={()=>editor.current?.undo()}>撤销</button><button type="button" title="重做" disabled={canvasBlocked} onClick={()=>editor.current?.redo()}>重做</button>{variantId&&(platform==='x_post'||platform==='x_thread')&&<XPostConversion key={variantId} body={body} platform={platform} disabled={canvasBlocked||saving||baselineBusy||materialsBusy||generating||xRendering||leaving||switching} onApply={(expected,next)=>{if(leavePending.current||xRenderInFlight.current||body!==expected||!editor.current?.replaceDocument(expected,next)){notify('正文正在输入或已有变化，请重新预览。');return false;}notify('已采用转换结果，可用正文工具栏撤销。');return true;}}/>}</div>
        {editorMode==='source'&&<><div className="wb-editor-toolbar" aria-label="正文格式工具"><button type="button" title="查找／替换（Ctrl F）" onClick={()=>editor.current?.find()}>查找</button><button type="button" title="二级标题" onClick={()=>editor.current?.line({type:'heading',level:2})}>H2</button><button type="button" title="加粗选中文字" onClick={()=>editor.current?.inline('**')}>加粗</button><button type="button" title="斜体" onClick={()=>editor.current?.inline('*')}>斜体</button><button type="button" title="引用" onClick={()=>editor.current?.line({type:'quote'})}>引用</button><button type="button" title="列表" onClick={()=>editor.current?.line({type:'bullet'})}>列表</button><button type="button" title="待办" onClick={()=>editor.current?.line({type:'task'})}>待办</button><button type="button" title="表格" onClick={()=>editor.current?.table()}>表格</button><button type="button" title="代码块" onClick={()=>editor.current?.block('\n```\n','\n```\n','代码')}>代码</button><button type="button" title="链接" onClick={()=>editor.current?.link()}>链接</button><button type="button" onClick={()=>setImageOpen(true)}>图片</button><button type="button" title="分隔线或串帖分帖" onClick={()=>insert('\n\n---\n\n')}>分隔</button></div><DocumentOutline body={body} onNavigate={(from,_to,source)=>{if(!editor.current?.focusRange(from,from,source))notify('正文正在输入或已发生变化，请稍后重试。');}}/></>}
        <div hidden={editorMode!=='source'}><MarkdownEditor key={'editor:'+(variantId||projectId)} ref={editor} value={body} onChange={setBody} theme={editorTheme} onBlur={event=>{const target=event.relatedTarget as Element|null;if(dirty&&!compareOpening.current&&target!==compareButton.current&&!target?.closest?.('.wb-document-outline'))persist('离开编辑区前保存').catch(()=>{});}} onImage={(incoming,position)=>{void uploadLocalImages(incoming,'body',position);}}/></div>
        {editorMode==='canvas'&&<WritingCanvas key={JSON.stringify([ownerId,variantId||projectId])} body={body} ownerId={ownerId} recordId={variantId||projectId} onBlocked={handleCanvasBlocked} apply={(expected,from,to,value)=>editor.current?.replaceSourceRange(expected,from,to,value)??false}/>}
        {imageUploadResults.length>0&&<details open className="wb-notice" aria-label="图片处理结果"><summary>图片处理结果 · {imageUploadResults.length} 项</summary><ul>{imageUploadResults.map((result,index)=><li key={index}>{result.name||'未命名图片'}：{result.status}</li>)}</ul></details>}
        {variantId&&['x_post','x_thread'].includes(platform)&&<div className="wb-media-attachments"><strong>帖文图片附件（{mediaAssets.length}/4）</strong><p>使用图片工具上传或选择素材，串帖附件用于首条帖子。</p>{mediaAssets.map(reference=><div key={reference} className="wb-list-row"><img src={reference} alt="待发布附件" width={64} height={64} style={{objectFit:'cover',borderRadius:6}}/><span>{text((store.assets||[]).find(x=>x.data.url===reference)?.data.name)||'图片附件'}</span><button type="button" onClick={()=>setMediaAssets(mediaAssets.filter(x=>x!==reference))}>移除附件</button></div>)}{mediaAssets.length>4&&<p role="alert" className="wb-alert danger">标准图片帖最多四张图片，请移除多余附件。</p>}</div>}
        <div className="wb-editor-status"><span>{count.toLocaleString()} 字符{formatted?.posts?' · X 加权 '+formatted.count+' 字符':''}</span><span>{body.split('\n').length} 行</span><span>服务器修订 {active?.revision||0}</span></div>
        <div className="wb-actions"><PortableEditorExport key={variantId||projectId} prepare={preparePortableExport} signature={editorSignature(title,body,variantId?{platform,theme,summary,cover,slug,tags,categories,mediaAssets,typography,contextText,xRender:active?.data.xRender}:{typography,contextText})} disabled={!active||saving||baselineBusy||materialsBusy||!!typographyError||canvasBlocked} notify={notify}/><button type="button" disabled={canvasBlocked} onClick={()=>download((title||'文稿')+'.md',body,'text/markdown;charset=utf-8')}>导出 Markdown</button><button type="button" disabled={!!typographyError||canvasBlocked} onClick={exportHTML}>导出 HTML</button><button type="button" disabled={canvasBlocked} onClick={exportJSON}>导出 JSON</button><button type="button" disabled={canvasBlocked} onClick={copyHTML}>{platform==='wechat'&&variantId?'复制公众号 HTML':'复制正文 HTML'}</button>{variantId&&<button type="button" className="primary" disabled={canvasBlocked} onClick={()=>persist('转入发布管理前保存').then(saved=>{if(saved)navigate('publish',saved.id);}).catch(e=>notify(e.message))}>前往发布管理</button>}</div>
      </Panel>
      {variantId&&publicationPlatform(platform)==='x_article'&&<XRenderPanel body={body} value={active?.data.xRender} disabled={dirty||saving||baselineBusy||materialsBusy||generating||historyOpen||!!baselineReview||creating||imageOpen||canvasBlocked||!ownerId} busy={xRendering} onGenerate={()=>void generateXImages()}/>}
      <Panel title="实时预览与兼容性" action={<div className="wb-tabs"><button type="button" className={previewTab==='preview'?'selected':''} onClick={()=>setPreviewTab('preview')}>预览</button><button type="button" className={previewTab==='issues'?'selected':''} onClick={()=>setPreviewTab('issues')}>检查 {issues.length}</button>{publicationPlatform(platform)==='x_article'&&variantId&&<button type="button" className={previewTab==='structure'?'selected':''} onClick={()=>setPreviewTab('structure')}>X 结构</button>}</div>}>
        {previewTab==='preview'?displayPreview.error?<p className="wb-alert" role="alert">{displayPreview.error}</p>:<div className={'wb-article-preview platform-'+(variantId?platform:'source')} dangerouslySetInnerHTML={{__html:displayPreview.html}}/>:previewTab==='structure'?<pre className="wb-json-preview">{JSON.stringify(formatted?.request||formatted?.conversion||{},null,2)}</pre>:<div className="wb-compatibility">{issues.length?issues.map((issue,i)=><div key={i} className={'wb-notice '+issue.severity}><Tag tone={issue.severity==='error'?'danger':''}>{issue.severity==='error'?'需处理':issue.severity==='warning'?'提示':'说明'}</Tag><p>{issue.message}{issue.line?`（第 ${issue.line} 行）`:''}</p></div>):<Empty title="当前格式检查通过">真实平台接收结果将在发布任务中记录。</Empty>}</div>}
      </Panel></section>
      <aside className="wb-assistant" id="wb-creation-assistant-panel" hidden={assistantCollapsed}><Panel title="AI 创作助手"><Field label="创作模型"><select value={modelId} onChange={e=>setModelId(e.target.value)}><option value="">选择已配置模型</option>{models.map(item=><option key={item.id} value={item.id}>{text(item.data.name)||text(item.data.model)||item.id}</option>)}</select></Field>{!models.length&&<div className="wb-notice"><p>先添加模型服务，随后可使用选题资料包进行真实 AI 对话。</p><button type="button" onClick={()=>navigate('settings')}>配置模型</button></div>}<div className="wb-chat-log" aria-live="polite">{messages.map((message,index)=><article key={index} className={'wb-chat-message '+message.role}><strong>{message.role==='user'?'你':'AI'}</strong><p>{message.content}</p>{message.role==='assistant'&&<button type="button" onClick={()=>reviewAI(message.content)}>预览采用</button>}</article>)}{!messages.length&&<Empty title="带着资料开始讨论">可讨论角度、生成提纲、修改段落，或按目标平台改写。AI 回复独立预览，由你决定是否采用。</Empty>}{generating&&<p role="status">模型正在生成…</p>}</div>{chatError&&<p className="wb-alert danger" role="alert">{chatError}</p>}<form onSubmit={sendAI}><Field label="给 AI 的要求"><textarea rows={4} value={chatInput} onChange={e=>setChatInput(e.target.value)} placeholder="例如：根据资料包列出三个切入角度，标注仍需核实的事实。"/></Field><button type="submit" className="primary" disabled={generating||!chatInput.trim()}>{generating?'生成中…':'发送'}</button></form></Panel>{aiCandidate&&<AIRevisionReview key={aiCandidate.id} candidate={aiCandidate} current={body} onApply={adoptAI} onInsert={insertAI} onClose={()=>setAiCandidate(null)} onRebase={()=>setAiCandidate({...aiCandidate,id:crypto.randomUUID(),base:body})}/>}</aside>
      </>}
    </div>
    {compareOpen&&<Modal title="平台稿对比" className="wb-compare-dialog" onClose={()=>{compareOpening.current=false;setCompareOpen(false);}}><PlatformCompare items={liveVariants} accounts={accounts} current={variantId?{id:variantId,title,body,platform,theme,typography,typographyError,cover,summary,mediaAssets,accountId,revision:active?.revision,dirty,xRender:active?.data.xRender}:null} coverage={coverage?.variants} onClose={()=>{compareOpening.current=false;setCompareOpen(false);}}/></Modal>}
    {creating&&<Modal title="新建创作项目" onClose={()=>setCreating(false)}><form onSubmit={e=>{e.preventDefault();createProject();}}><Field label="项目标题"><input autoFocus value={createTitle} onChange={e=>setCreateTitle(e.target.value)} placeholder="填写标题，或选择已有选题"/></Field><Field label="关联选题"><select value={createTopic} onChange={e=>setCreateTopic(e.target.value)}><option value="">不关联，直接创作</option>{topics.map(item=><option key={item.id} value={item.id}>{text(item.data.title)||item.id}</option>)}</select></Field><p>选择选题后，角度、材料摘要和来源链接会带入资料包。</p><button type="submit" className="primary">创建项目</button></form></Modal>}
    {baselineReview&&<Modal title="核对公共资料与平台稿来源" onClose={()=>{if(!baselineBusy)setBaselineReview(null);}}><div className="wb-baseline-review">
      <p>{baselineReview.comparison.baseline?'对照上次采用的资料基线与当前已保存的项目。采用资料基线会保留平台稿的独立标题、正文、排版与账号设置。':'旧平台稿没有完整的历史来源记录，无法认定当前资料就是原始来源。你可以核对下方当前项目，再明确建立新的资料基线。'}</p>
      <dl><dt>当前项目</dt><dd>{text(baselineReview.source.data.title)||'未命名项目'} · 修订 {baselineReview.source.revision}</dd><dt>上次采用</dt><dd>{baselineReview.comparison.baseline?new Date(baselineReview.comparison.baseline.capturedAt).toLocaleString('zh-CN')+' · 项目修订 '+baselineReview.comparison.baseline.projectRevision:'原始来源未知'}</dd><dt>当前平台稿</dt><dd>{text(baselineReview.variant.data.title)||'未命名平台稿'} · 修订 {baselineReview.variant.revision}</dd></dl>
      {(['title','body','context'] as const).map(field=>{
        const baseline=baselineReview.comparison.baseline,before=baseline?(field==='context'?sourceContextText(baseline.snapshot[field]):text(baseline.snapshot[field])):'',after=field==='context'?sourceContextText(baselineReview.comparison.current[field]):text(baselineReview.comparison.current[field]);
        const changed=baselineReview.comparison.changedFields.includes(field),difference=changeRegion(before,after);
        return <details key={field} className="wb-baseline-field" open={changed||!baseline}><summary>{sourceFieldLabels[field]}<span>{!baseline?'原始来源未知':changed?'已变化':'内容一致'}</span></summary>{changed&&<div className="wb-baseline-diff"><p>变更片段：上方为原内容，下方为当前内容；相同前后文已收起。</p><pre>{difference.prefix}<del>{difference.before||'（无删除）'}</del><ins>{difference.after||'（无新增）'}</ins>{difference.suffix}</pre></div>}<div className="wb-baseline-columns"><section><h4>上次采用的基线</h4><pre>{baseline?(before||'（空）'):'未记录，无法还原'}</pre></section><section><h4>当前项目（已保存）</h4><pre>{after||'（空）'}</pre></section></div></details>;
      })}
      <p>已创建的发布任务继续使用各自冻结的稿件版本。这里的采用或重建只保存当前平台稿。</p>
      {baselineError&&<p className="wb-alert danger" role="alert">{baselineError}</p>}
      <div className="wb-baseline-actions"><button type="button" className="primary" disabled={baselineBusy} onClick={()=>confirmBaseline('accept')}>{baselineBusy?'正在保存…':baselineReview.comparison.baseline?'采用当前资料基线，保留平台标题与正文':'以当前资料建立基线，保留平台标题与正文'}</button><label className="wb-baseline-confirm"><input type="checkbox" checked={rebuildConsent} disabled={baselineBusy} onChange={e=>setRebuildConsent(e.target.checked)}/><span>我确认用当前项目的标题和正文替换此平台稿。替换前的稿件会保留在服务器版本历史中。</span></label><button type="button" disabled={baselineBusy||!rebuildConsent} onClick={()=>confirmBaseline('rebuild')}>保留旧稿历史，再用当前源稿重建标题与正文</button></div>
    </div></Modal>}
    {historyOpen&&<Modal title="文稿版本历史" onClose={()=>setHistoryOpen(false)}><p>恢复前会保存当前稿。恢复标题、正文和该版本已记录的公众号排版；未记录排版的旧版本沿用当前设置，不猜测历史样式。资料基线、目标账号等平台设置保持当前。下方合并快速历史与服务器最近 100 次修订。</p>{historyLoading&&<p role="status">正在读取服务器历史…</p>}{historyError&&<p role="alert" className="wb-alert danger">服务器历史读取受阻：{historyError}。仍可查看已载入的快速历史。</p>}{historyVersions.length?historyVersions.map(version=><article key={version.id} className="wb-history-item"><div><strong>{version.title||'未命名稿件'}</strong><small>{new Date(version.at).toLocaleString('zh-CN')} · {version.reason} · {Object.prototype.hasOwnProperty.call(version,'typography')?(version.typography?'含自定义排版':'默认排版'):'排版未记录'}</small><p>{version.body.slice(0,180)}</p></div><button type="button" disabled={saving} onClick={()=>restoreVersion(version).catch(e=>notify(e.message))}>恢复此版本</button></article>):!historyLoading&&<Empty title="尚无不同的历史文稿">正文或排版修改并保存后，可在这里恢复前一版。</Empty>}</Modal>}
    {imageOpen&&<Modal title="插入图片或设置封面" onClose={()=>setImageOpen(false)}>{variantId&&<Field label="用途"><select value={imageTarget} onChange={e=>setImageTarget(e.target.value as 'body'|'cover')}><option value="body">{['x_post','x_thread'].includes(platform)?'帖文图片附件':'正文图片'}</option><option value="cover">当前平台稿件封面</option></select></Field>}<Field label={uploading?'正在上传…':'上传本地图片（最多10MB）'}><input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple={imageTarget!=='cover'} disabled={uploading} onChange={e=>{const incoming=Array.from(e.target.files||[]);if(incoming.length)void uploadLocalImages(incoming,imageTarget);e.target.value='';}}/></Field><CreationAssetPicker items={store.assets||[]} selectedUrl={imageUrl} onSelect={asset=>{setImageUrl(asset.url);setImageAlt(asset.name);}} coverage={coverage?.assets} loadMore={loadMore} refresh={refreshStrict||refresh} disabled={uploading}/><form onSubmit={e=>{e.preventDefault();try{const url=new URL(imageUrl,location.origin);if(!['https:','http:'].includes(url.protocol))throw new Error();const reference=imageUrl.startsWith('/api/workbench/assets/')?imageUrl:url.href;if(imageTarget==='cover'&&variantId)setCover(reference);else if(variantId&&['x_post','x_thread'].includes(platform))setMediaAssets(previous=>[...new Set([...previous,reference])]);else insert(`![${imageAlt.replace(/[\[\]]/g,'')}](${reference})`);setImageOpen(false);setImageUrl('');setImageAlt('');}catch{notify('请填写有效图片地址，或从素材库选择。');}}}><Field label="图片地址"><input required inputMode="url" value={imageUrl} onChange={e=>setImageUrl(e.target.value)} placeholder="https://… 或私有素材引用"/></Field><Field label="图片说明"><input value={imageAlt} onChange={e=>setImageAlt(e.target.value)}/></Field><p>本地原图留在私有素材库，发布时由服务端上传，不向平台暴露私有下载地址。</p><button type="submit" className="primary" disabled={uploading}>{imageTarget==='cover'&&variantId?'设置封面':variantId&&['x_post','x_thread'].includes(platform)?'添加图片附件':'插入图片'}</button></form></Modal>}
  </div>;
}
