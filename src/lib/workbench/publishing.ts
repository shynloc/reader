import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { assertScope, requireOwner } from './auth';
import { createRecord, getRecord, getRecordSecrets, updateRecord } from './records';
import { WorkbenchError } from './errors';
import type { Actor, RecordData, WBRecord } from './types';
import { formatPlatform, wechatContentPreserved, wechatImageSourcesPresent } from '../platform-format';
import {normalizeWechatTypography,WechatTypographyError,type WechatTypography} from '../wechat-typography';
import { materializeXRequest } from '../vendor/x-editor/validate';
import type { Article, MediaBinding } from '../vendor/x-editor/types';
import {loadAssetForPublication} from './assets';
import {zonedInput,zonedInputToUTC} from './zoned-time';
import {nativeDraftState,claimNativeDraft,completeNativeDraft} from './native-drafts';
import {validateXRender,expandXRender,type CapturedXAsset,type ValidatedXRender} from './x-render-server';
import {assertXRenderImportReview,hasXRenderImportReview} from './x-render-review';
import type {XRender} from './x-render-shared';
import {convert} from '../vendor/x-editor/convert';
import {publicationPlatform} from './publication-platform';
import {isWechatTheme} from '../wechat-themes';
import DOMPurify from 'isomorphic-dompurify';
import {privateAssetId,wechatPrivateMedia,captureWechatMedia,type WechatMediaGuard,type WechatMediaEntry} from './wechat-media-guard';
export {publicationPlatform} from './publication-platform';

const str=(x:unknown)=>typeof x==='string'?x:'';
const canonical=(x:unknown):string=>Array.isArray(x)?'['+x.map(canonical).join(',')+']':x&&typeof x==='object'?'{'+Object.keys(x).sort().map(key=>JSON.stringify(key)+':'+canonical((x as RecordData)[key])).join(',')+'}':JSON.stringify(x);
const hash=(x:unknown)=>createHash('sha256').update(canonical(x)).digest('hex');
class RemoteFailure extends Error { constructor(message:string,public uncertain=false){super(message);} }
type Tool={name:string;inputSchema?:{properties?:Record<string,unknown>;required?:string[];additionalProperties?:boolean}};
type Connection={record:WBRecord;secrets:Record<string,string>;url:URL;timeout:number;client?:Client;tools:Tool[];capabilities?:any;close:()=>Promise<void>};
type Frozen={title:string;body:string;platform:string;cover:string;summary:string;theme:string;typography?:WechatTypography;xRender?:XRender;slug:string;tags:unknown;categories:unknown;mediaIds:unknown;mediaAssets:unknown;accountHandle:string;accountExternalId:string};
type Execution={task:WBRecord;connection:Connection;actor:Actor;wechatMedia?:{guard:WechatMediaGuard;captured:Map<string,CapturedXAsset>};checkpoint:(patch:RecordData)=>Promise<void>};
type NativeDraft={key:string;remoteId:string;sourceTaskId:string;sourceSnapshotHash:string;operation:'publish'|'update-draft'};
type PublicationPermission={scope:'owner'|'publish:read'|'publish:draft'|'publish:execute';public:boolean};
/** Business authorization never grants generic record or credential access. */
export function assertPublicationPermission(actor:Actor,action:string,account?:WBRecord):PublicationPermission{
  const read=['read','get','check-result'].includes(action),draft=['draft','manual','update-draft'].includes(action),publicWrite=['publish','schedule'].includes(action);
  if(!read&&!draft&&!publicWrite)throw new WorkbenchError(400,'发布动作不受支持。','invalid_publication_action');
  const scope=read?'publish:read':draft?'publish:draft':'publish:execute';
  if(actor.type==='owner')return {scope:'owner',public:publicWrite};
  assertScope(actor,scope);
  if(publicWrite&&account?.data.agentPublishPolicy!=='allow')throw new WorkbenchError(403,'此账号尚未由所有者允许 Agent 公开发布；请所有者在账号设置中启用 Agent 发布策略。','agent_publication_policy');
  return {scope,public:publicWrite};
}
// Preserve the real requester for audit; these scopes exist only inside this service.
function taskActor(actor:Actor,write=false):Actor{return {...actor,scopes:[...new Set([...actor.scopes,'tasks:read',...(write?['tasks:write']:[])])]};}
function assertTaskEntry(actor:Actor){if(actor.type!=='owner'&&!actor.scopes.some(scope=>['*','publish:draft','publish:execute'].includes(scope)))assertScope(actor,'publish:draft');}
function assertTaskOwner(actor:Actor,task:WBRecord){if(actor.type!=='owner'&&task.data.createdById!==actor.id)throw new WorkbenchError(403,'Agent 只能执行、取消或重试自己发起的发布任务。','publication_actor_mismatch');}
async function publicationTask(id:string,actor:Actor){const task=await getRecord('tasks',id,taskActor(actor));if(task.data.type!=='publish')throw new WorkbenchError(400,'请选择发布任务。','invalid_task');return task;}
export async function getPublicationTask(actor:Actor,id:string){assertPublicationPermission(actor,'read');return publicationTask(id,actor);}
function frozenPermission(task:WBRecord,account:WBRecord){
  const authorization=task.data._publicationAuthorization as RecordData|undefined;
  if(authorization?.actorType!=='agent'&&task.data.createdByType!=='agent')return;
  const action=str(task.data.action),approval=task.data._publicationOwnerApproval as RecordData|undefined;
  const ownerApproved=approval?.actorType==='owner'&&approval.accountId===task.data.accountId&&approval.snapshotHash===task.data.snapshotHash&&approval.action===action;
  if(ownerApproved)return;
  if(!authorization||authorization.actorType!=='agent'||authorization.actorId!==task.data.createdById||authorization.actorId!==task.data._publicationPreparedBy||authorization.accountId!==task.data.accountId||authorization.action!==action||authorization.snapshotHash!==task.data.snapshotHash)throw new WorkbenchError(403,'Agent 发布任务缺少有效的冻结授权，请重新准备任务。','publication_not_authorized');
  if(action==='publish'&&(authorization.scope!=='publish:execute'||authorization.accountPolicy!=='allow'||account.data.agentPublishPolicy!=='allow'))throw new WorkbenchError(403,'所有者已收回或尚未授予此账号的 Agent 公开发布策略，未执行发布。','agent_publication_policy');
  if(action==='draft'&&authorization.scope!=='publish:draft')throw new WorkbenchError(403,'Agent 草稿任务缺少草稿授权。','publication_not_authorized');
}
function endpoint(value:string){let url:URL;try{url=new URL(value);}catch{throw new WorkbenchError(400,'发布连接器地址无效。','invalid_connector_url');}if(!['https:','http:'].includes(url.protocol)||url.username||url.password)throw new WorkbenchError(400,'发布连接器需要不含凭证的 HTTP / HTTPS 地址。','invalid_connector_url');return url;}
function cleanError(error:unknown,secrets:Record<string,string>){let message=error instanceof WorkbenchError||error instanceof RemoteFailure?error.message:'远端调用失败，结果可能尚未核验。';for(const secret of Object.values(secrets))if(secret)message=message.split(secret).join('[凭证]');return message.slice(0,600);}
function unwrap(result:any):any{
  if(result?.structuredContent)return unwrap(result.structuredContent);
  if(Array.isArray(result?.content)){const block=result.content.find((x:any)=>x.type==='text');if(block?.text){try{return unwrap(JSON.parse(block.text));}catch{return {message:block.text};}}}
  if(result?.result&&typeof result.result==='object')return unwrap(result.result);
  return result;
}
function value(result:any,...keys:string[]):any{for(const target of [result,result?.data,result?.result,result?.wechat,result?.wechat_result])for(const key of keys)if(target?.[key]!==undefined&&target[key]!==null&&target[key]!=='')return target[key];return undefined;}
function remoteId(result:any,...keys:string[]){const id=value(result,...keys);return typeof id==='string'||typeof id==='number'?String(id):'';}
function remoteURL(result:any,...keys:string[]){const url=value(result,...keys);if(typeof url!=='string')return '';try{const parsed=new URL(url);return ['http:','https:'].includes(parsed.protocol)?parsed.href:'';}catch{return '';}}
function wpBase(connection:Connection){const url=new URL(connection.url);url.search='';url.hash='';let path=url.pathname.replace(/\/$/,'');if(!path.endsWith('/wp-json/wp/v2'))path+='/wp-json/wp/v2';url.pathname=path;return url.href;}
function headers(connection:Connection){return {'Content-Type':'application/json',...(connection.secrets.apiKey?{Authorization:'Bearer '+connection.secrets.apiKey}:{})};}
async function request(connection:Connection,path:string,init:RequestInit={},write=false,wordpress=false){
  const auth=wordpress?{'Authorization':'Basic '+Buffer.from(str(connection.record.data.username)+':'+(connection.secrets.password||connection.secrets.apiKey||'')).toString('base64')}:{};
  let response:Response;
  try{response=await fetch((wordpress?wpBase(connection):connection.url.href.replace(/\/$/,''))+path,{...init,redirect:'error',headers:{...headers(connection),...auth,...init.headers},signal:AbortSignal.timeout(connection.timeout)});}catch{throw new RemoteFailure(write?'远端写入超时或连接中断，请核验结果后再处理。':'连接器查询失败或超时。',write);}
  let data:any;try{data=await response.json();}catch{throw new RemoteFailure('远端没有返回可核验的 JSON 结果。',write);}
  if(!response.ok)throw new RemoteFailure('发布服务返回 HTTP '+response.status+'。',write&&(response.status>=500||response.status===408));
  return data;
}
function tool(connection:Connection,name:string):Tool{
  const matches=connection.tools.filter(x=>x.name===name||x.name.endsWith('_'+name));
  if(matches.length!==1)throw new WorkbenchError(409,matches.length?'发布工具名称存在歧义，请调整连接器。':'连接器不支持 '+name+'，未执行此操作。','unsupported_capability');return matches[0];
}
async function invoke(connection:Connection,name:string,args:Record<string,unknown>,write=false){
  const selected=tool(connection,name),properties=selected.inputSchema?.properties;
  const mapped=properties?Object.fromEntries(Object.entries(args).filter(([key])=>key in properties)):args;
  const missing=(selected.inputSchema?.required||[]).filter(key=>mapped[key]===undefined||mapped[key]===null||mapped[key]==='');
  if(missing.length)throw new WorkbenchError(409,'工具 '+selected.name+' 还需要字段：'+missing.join('、')+'。','missing_platform_fields');
  let raw:any;try{raw=await connection.client!.callTool({name:selected.name,arguments:mapped},undefined,{timeout:connection.timeout});}catch{throw new RemoteFailure(write?'平台工具没有返回确定结果，请核验后处理。':'平台工具查询失败。',write);}
  const result=unwrap(raw),error=value(result,'error'),code=Number(value(result,'status_code','statusCode','http_status')||0);
  if(raw.isError||error||value(result,'success')===false||Number(value(result,'errcode')||0)!==0){const definitive=(code>=400&&code<500&&code!==408)||Number(value(result,'errcode')||0)!==0;throw new RemoteFailure('平台工具拒绝请求'+(code?'（HTTP '+code+'）':'')+'，请检查账号权限、参数或平台额度。',write&&!definitive);}
  return result;
}
async function connect(record:WBRecord):Promise<Connection>{
  if(record.data.enabled===false)throw new WorkbenchError(409,'发布连接器已停用。','connector_disabled');
  const secrets=await getRecordSecrets('connectors',record.id),url=endpoint(str(record.data.baseUrl));
  const timeout=Math.min(120000,Math.max(50,Number(record.data.timeoutMs)||30000));
  const connection:Connection={record,secrets,url,timeout,tools:[],close:async()=>{}};
  if(record.data.transport==='wordpress'){
    if(!record.data.username||!(secrets.password||secrets.apiKey))throw new WorkbenchError(409,'WordPress 需要用户名和应用程序密码。','connector_not_configured');
    const me=await request(connection,'/users/me?context=edit',{},false,true);
    if(!me.id||!(me.capabilities?.edit_posts===true||me.is_super_admin===true))throw new WorkbenchError(403,'WordPress 尚未确认此账号的文章写入权限。','remote_permission');
    connection.capabilities={protocol:'wordpress-rest-v2',identity:{id:String(me.id),name:str(me.name),username:str(me.slug)},platforms:['wordpress'],actions:['draft',...(me.capabilities?.publish_posts===true||me.is_super_admin===true?['publish']:[])]};
  }else if(record.data.transport==='mcp'){
    const client=new Client({name:'reader-publishing',version:'1.0.0'});connection.client=client;
    const authHeaders:Record<string,string>={};if(secrets.apiKey)authHeaders.Authorization='Bearer '+secrets.apiKey;
    const opts={requestInit:{headers:authHeaders}};
    const useSSE=record.data.protocol==='sse'||(!record.data.protocol&&/\/sse\/?$/.test(url.pathname));
    const transport=useSSE?new SSEClientTransport(url,opts):new StreamableHTTPClientTransport(url,opts);
    connection.close=async()=>{try{await client.close();}catch{}};
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      await Promise.race([client.connect(transport,{timeout}),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('connection_timeout')),timeout);})]);
      clearTimeout(timer);const discovered:Tool[]=[],seen=new Set<string>();let cursor:string|undefined;
      do{const page=await client.listTools(cursor?{cursor}:undefined,{timeout});discovered.push(...page.tools as Tool[]);cursor=page.nextCursor;if(discovered.length>1000||cursor&&seen.has(cursor))throw new Error('tool_discovery_limit');if(cursor)seen.add(cursor);}while(cursor);
      connection.tools=discovered;
    }catch{await connection.close();throw new WorkbenchError(502,'MCP 初始化或工具发现失败，请检查服务地址、协议和凭证。','connector_unreachable');}finally{clearTimeout(timer);}
  }else if(record.data.transport==='http'){
    const capabilities=await request(connection,'/capabilities');
    if(capabilities.protocol!=='reader-publisher-v1'||!Array.isArray(capabilities.actions)||!Array.isArray(capabilities.platforms))throw new WorkbenchError(409,'HTTP 服务未声明 reader-publisher-v1 能力契约。','unsupported_capability');connection.capabilities=capabilities;
  }else throw new WorkbenchError(409,'发布连接器协议不受支持。','unsupported_transport');
  return connection;
}
function capability(connection:Connection,frozen:Frozen,action:string){
  if(connection.record.data.transport==='wordpress'){if(frozen.platform!=='wordpress')throw new WorkbenchError(409,'WordPress 连接器不能发布到所选平台。');if(!connection.capabilities?.actions.includes(action))throw new WorkbenchError(403,'WordPress 账号尚未获得此操作权限。','remote_permission');return;}
  if(connection.record.data.transport==='http'){if(!connection.capabilities.platforms.map(publicationPlatform).includes(frozen.platform)||!connection.capabilities.actions.includes(action))throw new WorkbenchError(409,'HTTP 连接器没有声明此平台或操作。','unsupported_capability');return;}
  if(frozen.platform==='wechat'){tool(connection,'create_draft');if(action==='publish')tool(connection,'publish_draft');}
  else if(frozen.platform==='x_post'){tool(connection,action==='draft'?'save_draft':'create_post');}
  else if(frozen.platform==='x_thread'){if(action==='draft')tool(connection,'save_draft');else tool(connection,'create_post');}
  else if(frozen.platform==='x_article'){tool(connection,'create_article_draft');if(action==='publish')tool(connection,'publish_article');}
  else throw new WorkbenchError(409,'此平台没有可核验的直连发布能力，请使用人工发布。','unsupported_capability');
}
async function checkpoint(context:Execution,patch:RecordData){await context.checkpoint(patch);}
async function call(context:Execution,stage:string,name:string,args:Record<string,unknown>){
  const calls=Array.isArray(context.task.data.calls)?[...context.task.data.calls]:[];
  calls.push({stage,tool:name,status:'started',at:new Date().toISOString()});await checkpoint(context,{calls,stage});
  try{const result=await invoke(context.connection,name,args,true);calls[calls.length-1]={...calls.at(-1),status:'completed',at:new Date().toISOString()};await checkpoint(context,{calls});return result;}
  catch(error){calls[calls.length-1]={...calls.at(-1),status:error instanceof WorkbenchError?'not_sent':error instanceof RemoteFailure&&!error.uncertain?'rejected':'unknown',at:new Date().toISOString()};await checkpoint(context,{calls});throw error;}
}
function legacyPrivateAssetId(reference:string){
  let path=reference;if(reference.startsWith('asset:'))return /^asset:(asset-[0-9a-f-]+)$/i.exec(reference)?.[1]||'';
  if(/^https?:\/\//i.test(reference)){try{const url=new URL(reference);if(!process.env.APP_URL||url.origin!==new URL(process.env.APP_URL).origin)return '';path=url.pathname;}catch{return '';}}
  return /^\/api\/workbench\/assets\/(asset-[0-9a-f-]+)$/i.exec(path)?.[1]||'';
}
async function uploadImage(context:Execution,url:string,kind:'thumb'|'content'|'x',index:string,captured?:CapturedXAsset,mediaEntry?:WechatMediaEntry){
  const uploads={...(context.task.data.uploads as Record<string,any>||{})},key=hash({url,kind});
  const bindings={...(context.task.data.wechatUploadBindings as Record<string,unknown>||{})};
  if(uploads[key]){if(mediaEntry&&hash(bindings[key]||null)!==hash(mediaEntry))throw new WorkbenchError(409,'已上传素材缺少匹配的冻结摘要，请先核验平台状态。','wechat_media_cache_unverified');return uploads[key];}
  const assetId=kind==='x'?legacyPrivateAssetId(url):privateAssetId(url),asset=captured||(assetId?await loadAssetForPublication(assetId):undefined);if(!asset)endpoint(url);
  const result=kind==='x'?await call(context,'media-'+index,'upload_media',{...(asset?{media_base64:asset.buffer.toString('base64'),media_type:asset.mime}:{media_url:url}),filename:asset?.name||'reader-'+index+'.png'}):asset?await call(context,'media-'+index,'upload_image_staging',{image_base64:asset.buffer.toString('base64'),kind,filename:asset.name}):await call(context,'media-'+index,'upload_image_from_url',{url,kind,filename:'reader-'+index+'.png'});
  const uploaded=kind==='content'?remoteURL(result,'url','wechat_url','content_url'):remoteId(result,'media_id','mediaId','id');
  if(!uploaded)throw new RemoteFailure('图片工具没有返回必需的媒体标识或地址。',true);
  uploads[key]=uploaded;if(mediaEntry)bindings[key]=mediaEntry;await checkpoint(context,{uploads,...(mediaEntry?{wechatUploadBindings:bindings}:{})});return uploaded;
}
async function verifyXAccount(connection:Connection,frozen:Frozen){
  if(frozen.platform.startsWith('x_')&&connection.tools.some(x=>x.name==='get_me'||x.name.endsWith('_get_me'))){
    const me=await invoke(connection,'get_me',{}),username=str(value(me,'username')).replace(/^@/,'').toLowerCase(),expected=frozen.accountHandle.replace(/^@/,'').toLowerCase();
    if((expected&&username!==expected)||(frozen.accountExternalId&&remoteId(me,'id')!==frozen.accountExternalId))throw new WorkbenchError(409,'连接器中的 X 账号与目标账号不一致，未执行发布。','account_mismatch');
  }
}
const wechatHtmlTags=()=>/<\/?[a-z][a-z0-9]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
function wechatImageSource(tag:string){return (DOMPurify.sanitize(tag,{ALLOWED_TAGS:['img'],ALLOWED_ATTR:['src'],RETURN_DOM:true}) as Element).querySelector('img')?.getAttribute('src')??null;}
function validateWechatImageSources(html:string){
  if(!wechatImageSourcesPresent(html))throw new WorkbenchError(409,'正文图片缺少有效地址；请补齐或移除缺图后再准备。','missing_image_source');
}
function wechatImageAttribute(tag:string){
  const attrs=/\s+([^\s=/>]+)\s*=\s*"([^"]*)"/g;let attribute:RegExpExecArray|null;
  while((attribute=attrs.exec(tag)))if(attribute[1].toLowerCase()==='src')return attribute;
  return null;
}
const isWechatHostedImage=(url:string)=>/^https?:\/\/(?:[^/]+\.)?mmbiz\.qpic\.cn\//i.test(url);
/** Old unguarded jobs are stopped if the corrected rewrite would differ from
 * their original broad replacement, before any media upload occurs. */
function assertLegacyWechatTransferCompatible(task:WBRecord,html:string){
  if(Object.hasOwn(task.data,'wechatFormatGuard'))return;
  const placeholder=(url:string)=>'WB_IMAGE_'+hash(url)+'_END';
  let old=html;const urls=[...html.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)].map(match=>match[1].replace(/&amp;/g,'&'));
  for(const url of urls)if(!isWechatHostedImage(url))old=old.split(url.replace(/&/g,'&amp;')).join(placeholder(url));
  let revised='',cursor=0;
  for(const match of html.matchAll(wechatHtmlTags())){
    const tag=match[0],start=match.index!;revised+=html.slice(cursor,start);cursor=start+tag.length;
    if(!/^<img(?:\s|>)/i.test(tag)){revised+=tag;continue;}
    const attr=wechatImageAttribute(tag),url=wechatImageSource(tag);
    if(!attr||!url||isWechatHostedImage(url)){revised+=tag;continue;}
    const valueStart=attr.index+attr[0].indexOf('"')+1;
    revised+=tag.slice(0,valueStart)+placeholder(url)+tag.slice(valueStart+attr[2].length);
  }
  revised+=html.slice(cursor);
  if(old!==revised)throw new WorkbenchError(409,'历史任务的图片转存会改变正文或链接；请先核验原任务及平台状态，再回创作页手动保存生成新修订，重新准备并核对。','legacy_wechat_image_rewrite_changed');
}
async function validateWechatMcpImageSources(context:Execution,html:string,cover:string){
  const uploads=context.task.data.uploads as Record<string,unknown>|undefined,seen=new Set<string>(),captured=context.wechatMedia?.captured||new Map<string,CapturedXAsset>();
  for(const match of html.matchAll(wechatHtmlTags())){
    if(!/^<img(?:\s|>)/i.test(match[0]))continue;
    const url=wechatImageSource(match[0]);if(!url||isWechatHostedImage(url)||seen.has(url))continue;seen.add(url);
    // An already uploaded image can be reused even if its original is gone.
    if(uploads?.[hash({url,kind:'content'})])continue;
    const asset=privateAssetId(url);if(asset){if(!captured.has(url))throw new WorkbenchError(409,'私有素材未完成冻结校验，请核验原任务并保存新修订。','wechat_media_unverified');}else endpoint(url);
  }
  const coverAsset=privateAssetId(cover);if(coverAsset&&!uploads?.[hash({url:cover,kind:'thumb'})]&&!captured.has(cover))throw new WorkbenchError(409,'私有封面未完成冻结校验，请核验原任务并保存新修订。','wechat_media_unverified');
  return captured;
}
/** Rewrite only sanitized img src values; preserve the rest of the HTML bytes. */
async function transferWechatImages(context:Execution,html:string,captured:Map<string,CapturedXAsset>){
  let result='',cursor=0,index=0;
  for(const match of html.matchAll(wechatHtmlTags())){
    const tag=match[0],start=match.index!;
    result+=html.slice(cursor,start);cursor=start+tag.length;
    if(!/^<img(?:\s|>)/i.test(tag)){result+=tag;continue;}
    // DOMPurify has already serialized attributes as double-quoted strings.
    // Scanning entire attributes avoids mistaking text inside title/alt for src.
    const src=wechatImageAttribute(tag);
    const url=wechatImageSource(tag);if(!src||!url?.trim())throw new WorkbenchError(409,'正文图片缺少有效地址；请补齐或移除缺图后再准备。','missing_image_source');
    if(isWechatHostedImage(url)){result+=tag;index++;continue;}
    const entry=context.wechatMedia?.guard.assets.find(item=>item.reference===url&&item.kind==='content');
    const uploaded=await uploadImage(context,url,'content',String(index++),captured.get(url),entry);
    const valueStart=src.index+src[0].indexOf('"')+1,valueEnd=valueStart+src[2].length;
    const safe=uploaded.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    result+=tag.slice(0,valueStart)+safe+tag.slice(valueEnd);
  }
  return result+html.slice(cursor);
}
async function executeMCP(context:Execution,frozen:Frozen,action:string,render?:ValidatedXRender){
  const connection=context.connection;await verifyXAccount(connection,frozen);
  if(frozen.platform==='wechat'){
    if(!frozen.cover)throw new WorkbenchError(409,'公众号草稿需要封面 URL 或 thumb_media_id。','missing_platform_fields');
    const formatted=formatPlatform({...frozen,platform:'wechat'});validateWechatImageSources(formatted.html);assertLegacyWechatTransferCompatible(context.task,formatted.html);const captured=await validateWechatMcpImageSources(context,formatted.html,frozen.cover);
    let cover=frozen.cover;if(/^https?:\/\//i.test(cover)||privateAssetId(cover))cover=await uploadImage(context,cover,'thumb','cover',captured.get(cover),context.wechatMedia?.guard.assets.find(item=>item.reference===cover&&item.kind==='thumb'));
    const content=await transferWechatImages(context,formatted.html,captured);
    const result=await call(context,'create-draft','create_draft',{title:frozen.title,content,thumb_media_id:cover,digest:frozen.summary,author:context.task.data.author||''});
    const mediaId=remoteId(result,'media_id','mediaId','id');if(!mediaId)throw new RemoteFailure('微信没有返回草稿标识，请核验草稿箱。',true);
    await checkpoint(context,{remoteDraftId:mediaId});if(action==='draft')return {status:'draft',remoteDraftId:mediaId,message:'图文已保存到公众号草稿箱。'};
    const published=await call(context,'publish-draft','publish_draft',{media_id:mediaId,confirmed:true});
    const publishId=remoteId(published,'publish_id','publishId','article_id','id');if(!publishId)throw new RemoteFailure('微信发布未返回可追踪的任务标识。',true);
    return {status:'submitted',remoteDraftId:mediaId,remoteId:publishId,resultUrl:remoteURL(published,'url','article_url'),message:'微信已接收发布请求，公开状态仍待平台核验。'};
  }
  if(frozen.platform==='x_post'||frozen.platform==='x_thread'){
    const posts=formatPlatform(frozen).posts||[];const partial=Array.isArray(context.task.data.partialResults)?[...context.task.data.partialResults]:[];
    const mediaIds=Array.isArray(frozen.mediaIds)?frozen.mediaIds.filter(x=>typeof x==='string'):[];
    const mediaAssets=Array.isArray(frozen.mediaAssets)?frozen.mediaAssets.filter(x=>typeof x==='string'):[];
    if(mediaIds.length+mediaAssets.length>4)throw new WorkbenchError(400,'X 标准图片帖最多四张图片，请减少附件。','too_many_media');
    for(let index=0;index<mediaAssets.length;index++)mediaIds.push(await uploadImage(context,mediaAssets[index],'x','post-attachment-'+index));
    for(let index=partial.length;index<posts.length;index++){
      const result=await call(context,'post-'+index,action==='draft'?'save_draft':'create_post',{text:posts[index].text,title:frozen.title,media_ids:index===0?mediaIds:undefined,reply_to_id:index>0&&action==='publish'?partial[index-1].remoteId:undefined,made_with_ai:false});
      const id=remoteId(result,action==='draft'?'draft_id':'post_id','id');if(!id)throw new RemoteFailure('X 未返回第 '+(index+1)+' 条的标识，请核验后处理。',true);
      const url=remoteURL(result,'url','public_url','status_url')||(action==='publish'?'https://x.com/i/status/'+encodeURIComponent(id):'');
      partial.push({index,remoteId:id,resultUrl:url});await checkpoint(context,{partialResults:partial});
    }
    return {status:action==='draft'?'draft':'published',remoteId:partial[0]?.remoteId,resultUrl:partial[0]?.resultUrl||'',message:action==='draft'?'帖子已存为连接器本地草稿；尚未发布到 X。':'X 已返回全部帖子的发布标识。',partialResults:partial};
  }
  if(frozen.platform==='x_article'){
    const formatted=formatPlatform(frozen),conversion=expandXRender(render?.conversion||formatted.conversion!,render?.mapping);
    const media:Record<string,MediaBinding>={};
    for(const [index,node]of conversion.nodes.entries())if(node.kind==='image'){
      const reference=node.path||(node.assetId?'asset:'+node.assetId:'');
      if(!reference||(!/^https?:\/\//i.test(reference)&&!legacyPrivateAssetId(reference)))throw new WorkbenchError(409,'X 正文存在尚未解析为可上传来源的图片。','unresolved_media');
      const id='image-'+index,assetId=legacyPrivateAssetId(reference),captured=assetId?render?.assets.get(assetId):undefined;media[id]={media_id:await uploadImage(context,reference,'x',String(index),captured),media_category:'tweet_image'};node.assetId=id;
    }
    let coverId:string|undefined;if(frozen.cover){coverId='cover';media.cover={media_id:/^https?:\/\//i.test(frozen.cover)||legacyPrivateAssetId(frozen.cover)?await uploadImage(context,frozen.cover,'x','cover'):frozen.cover,media_category:'tweet_image'};}
    const now=new Date().toISOString(),article:Article={schemaVersion:'1.0.0',id:context.task.id,revision:context.task.revision,title:frozen.title,body:frozen.body,assets:[],createdAt:now,updatedAt:now,...(coverId?{coverId}:{})};
    const request=materializeXRequest(article,conversion,media);
    const result=await call(context,'create-article-draft','create_article_draft',{title:request.title,content_state:request.content_state,cover_media_id:media.cover?.media_id,publish:false});
    const articleId=remoteId(result,'article_id','id');if(!articleId)throw new RemoteFailure('X 没有返回文章草稿标识。',true);await checkpoint(context,{remoteDraftId:articleId});
    if(action==='draft')return {status:'draft',remoteDraftId:articleId,message:'X 文章草稿已创建。'};
    const published=await call(context,'publish-article','publish_article',{article_id:articleId}),postId=remoteId(published,'post_id','id');
    if(!postId)return {status:'submitted',remoteDraftId:articleId,remoteId:remoteId(published,'article_id')||articleId,remoteKind:'article',message:'X 已接收文章发布请求，尚未获得公开帖文标识。'};
    return {status:'published',remoteDraftId:articleId,remoteId:postId,resultUrl:remoteURL(published,'public_url','status_url','url')||'https://x.com/i/article/'+encodeURIComponent(articleId),message:'X 已返回文章公开发布标识。'};
  }
  throw new WorkbenchError(409,'平台不支持直接发布。');
}
async function taxonomy(connection:Connection,kind:'tags'|'categories',input:unknown){
  const values=Array.isArray(input)?input:typeof input==='string'?input.split(/[,，]/).map(x=>x.trim()).filter(Boolean):[];const ids:number[]=[];
  for(const entry of values){if(/^\d+$/.test(String(entry))){ids.push(Number(entry));continue;}const result=await request(connection,'/'+kind+'?search='+encodeURIComponent(String(entry)),{},false,true);const match=Array.isArray(result)?result.find(x=>String(x.name).toLowerCase()===String(entry).toLowerCase()):undefined;if(!match?.id)throw new WorkbenchError(409,'WordPress 中找不到'+(kind==='tags'?'标签':'分类')+'“'+String(entry).slice(0,80)+'”，请先在平台中建立或填写已有 ID。','taxonomy_missing');ids.push(match.id);}
  return ids;
}
async function uploadWordPressAsset(context:Execution,reference:string,index:string){
  const uploads={...(context.task.data.uploads as Record<string,any>||{})},key=hash({reference,kind:'wordpress'});if(uploads[key])return uploads[key] as {id:string;url:string};
  const id=legacyPrivateAssetId(reference);if(!id)throw new WorkbenchError(409,'WordPress 图片需要私有素材引用或已有媒体 ID。','unresolved_media');
  const asset=await loadAssetForPublication(id);
  await checkpoint(context,{stage:'wordpress-media-'+index,remoteWriteStartedAt:new Date().toISOString(),remoteWriteOutcome:'pending'});
  const result=await request(context.connection,'/media',{method:'POST',headers:{'Content-Type':asset.mime,'Content-Disposition':`attachment; filename="reader-image"; filename*=UTF-8''${encodeURIComponent(asset.name)}`,'Idempotency-Key':context.task.id+'-media-'+key},body:new Uint8Array(asset.buffer)},true,true);
  const mediaId=remoteId(result,'id'),url=remoteURL(result,'source_url','url');if(!mediaId||!url)throw new RemoteFailure('WordPress 素材上传未返回媒体 ID 和公开地址。',true);
  const uploaded={id:mediaId,url};uploads[key]=uploaded;await checkpoint(context,{uploads,remoteWriteOutcome:'completed'});return uploaded;
}
async function wordPressPayload(context:Execution,frozen:Frozen,status:'draft'|'publish'){
    let cover=frozen.cover,content=formatPlatform(frozen).html;
    if(legacyPrivateAssetId(cover))cover=(await uploadWordPressAsset(context,cover,'cover')).id;
    if(cover&&!/^\d+$/.test(cover))throw new WorkbenchError(409,'WordPress 封面需要私有素材引用或已上传媒体 ID。','unresolved_media');
    const images=[...content.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)].map(m=>m[1].replace(/&amp;/g,'&'));
    for(let i=0;i<images.length;i++){const reference=images[i];if(legacyPrivateAssetId(reference)){const uploaded=await uploadWordPressAsset(context,reference,String(i));content=content.split(reference.replace(/&/g,'&amp;')).join(uploaded.url.replace(/&/g,'&amp;'));}}
    return {title:frozen.title,content,status,excerpt:frozen.summary,...(frozen.slug?{slug:frozen.slug}:{}),...(cover?{featured_media:Number(cover)}:{}),tags:await taxonomy(context.connection,'tags',frozen.tags),categories:await taxonomy(context.connection,'categories',frozen.categories)};
}
async function executeHTTP(context:Execution,frozen:Frozen,action:string){
  const wordpress=context.connection.record.data.transport==='wordpress';let payload:any;
  if(wordpress)payload=await wordPressPayload(context,frozen,action==='draft'?'draft':'publish');else {
    if((frozen.platform==='wechat'?wechatPrivateMedia(frozen,formatPlatform(frozen).html).length>0:!!legacyPrivateAssetId(frozen.cover))||/\/api\/workbench\/assets\/asset-/i.test(frozen.body))throw new WorkbenchError(409,'当前 HTTP 发布契约尚未声明私有素材转存能力，请使用支持媒体上传的连接器。','unresolved_media');
    payload={action,platform:frozen.platform,account:{handle:frozen.accountHandle,externalId:frozen.accountExternalId},content:{...frozen,html:formatPlatform(frozen).html},idempotencyKey:context.task.id};
  }
  await checkpoint(context,{stage:'remote-write',remoteWriteStartedAt:new Date().toISOString(),remoteWriteOutcome:'pending',...(wordpress&&action==='draft'?{platformDraftPayload:payload}:{})});
  const result=await request(context.connection,wordpress?'/posts':'/publications',{method:'POST',headers:{'Idempotency-Key':context.task.id},body:JSON.stringify(payload)},true,wordpress);
  const id=remoteId(result,'id','publicationId','post_id');if(!id)throw new RemoteFailure('平台没有返回可追踪的内容标识。',true);
  const status=str(result.status),published=['publish','published'].includes(status),draft=['draft','pending','private'].includes(status);
  return {status:published?'published':action==='draft'&&draft?'draft':'submitted',remoteId:id,resultUrl:remoteURL(result,'link','url','public_url'),message:published?'平台已确认公开发布。':action==='draft'&&draft?'平台草稿已保存。':'平台已接收，最终状态待核验。'};
}
export function freezeVariant(variant:WBRecord,account:WBRecord):Frozen{
  const platform=publicationPlatform(variant.data.platform);let typography:WechatTypography|undefined;
  if(platform==='wechat')try{typography=normalizeWechatTypography(variant.data.typography);}catch(error){if(!(error instanceof WechatTypographyError))throw error;throw new WorkbenchError(400,error.message,error.code);}
  return {title:str(variant.data.title),body:str(variant.data.body),platform,cover:str(variant.data.cover||variant.data.thumb_media_id),summary:str(variant.data.summary),theme:str(variant.data.theme),...(typography?{typography}:{}),slug:str(variant.data.slug),tags:variant.data.tags||[],categories:variant.data.categories||[],mediaIds:variant.data.mediaIds||[],mediaAssets:variant.data.mediaAssets||[],accountHandle:str(account.data.handle||account.data.username),accountExternalId:str(account.data.externalId)};
}
/** Only new work is rejected; previously frozen tasks and batches remain usable. */
export function assertNewWechatTheme(platform:string,theme:unknown){
  if(platform==='wechat'&&theme!==undefined&&theme!==null&&theme!==''&&(typeof theme!=='string'||!isWechatTheme(theme)))throw new WorkbenchError(400,'公众号排版未知或无效，请选择可用模板后重新准备。','unknown_wechat_theme');
}
export function assertWechatContentPreserved(frozen:Parameters<typeof formatPlatform>[0],html:string,requireImages=true){
  if(frozen.platform==='wechat'&&!wechatContentPreserved(frozen.body,html))throw new WorkbenchError(409,'公众号模板未能完整保留正文或图片属性；请更换可用模板或修改有关属性，保存新修订后重新核对。','wechat_content_changed');
  if(frozen.platform==='wechat'&&requireImages)validateWechatImageSources(html);
}
async function verifyWechatMediaTask(task:WBRecord,frozen:Frozen,html:string){
  if(frozen.platform!=='wechat')return undefined;
  const refs=wechatPrivateMedia(frozen,html),has=Object.hasOwn(task.data,'wechatMediaGuard');
  if(!has){if(refs.length)throw new WorkbenchError(409,'历史任务未冻结私有素材；请先核验原任务与平台状态，回创作页保存新修订后重新准备。','wechat_media_unverified');return undefined;}
  const result=await captureWechatMedia(frozen,html,task.data.wechatMediaGuard);
  const uploads=task.data.uploads as Record<string,unknown>|undefined,bindings=task.data.wechatUploadBindings as Record<string,unknown>|undefined;
  for(const entry of result.guard.assets){const key=hash({url:entry.reference,kind:entry.kind});if(uploads?.[key]&&hash(bindings?.[key]||null)!==hash(entry))throw new WorkbenchError(409,'已上传素材缺少匹配的冻结摘要，请先核验平台状态。','wechat_media_cache_unverified');}
  return result;
}
function assertMatchingWechatMedia(task:WBRecord,guard:WechatMediaGuard|undefined){
  if(guard&&(Object.hasOwn(task.data,'wechatMediaGuard')||guard.assets.length>0)&&hash(task.data.wechatMediaGuard||null)!==hash(guard))throw new WorkbenchError(409,'已有任务的私有素材摘要不同或未冻结，请核验原任务和平台状态。','wechat_media_changed');
}
const formattedHash=(frozen:Parameters<typeof formatPlatform>[0])=>{const formatted=formatPlatform(frozen);return hash({html:formatted.html,posts:formatted.posts||null,platform:frozen.platform});};
/** New WeChat tasks bind the exact local HTML formatter output. Older tasks
 * have no guard and retain their existing execution behavior. */
export function wechatFormatGuard(frozen:Parameters<typeof formatPlatform>[0],formatted?:ReturnType<typeof formatPlatform>){
  if(frozen.platform!=='wechat')return undefined;
  return {version:'wechat-html-sha256-v1',hash:formatted?hash({html:formatted.html,posts:formatted.posts||null,platform:frozen.platform}):formattedHash(frozen)};
}
export function assertWechatFormatGuardValue(guard:unknown,frozen:Parameters<typeof formatPlatform>[0]){
  if(frozen.platform!=='wechat'||!guard||typeof guard!=='object'||Array.isArray(guard)||Object.keys(guard).sort().join(',')!=='hash,version'||(guard as RecordData).version!=='wechat-html-sha256-v1'||typeof (guard as RecordData).hash!=='string'||!/^[a-f0-9]{64}$/.test((guard as RecordData).hash as string))throw new WorkbenchError(409,'公众号排版冻结信息无效；请先核验原任务及平台状态，再回创作页手动保存生成新修订，重新准备并核对。','wechat_format_guard_invalid');
  if(formattedHash(frozen)!==(guard as RecordData).hash)throw new WorkbenchError(409,'公众号排版与准备时不一致，本次未提交新的平台写入；请先核验原任务及平台状态，再回创作页手动保存生成新修订，重新准备并核对。','wechat_format_changed');
}
function assertWechatFormatGuard(task:WBRecord,frozen:Frozen){
  if(Object.prototype.hasOwnProperty.call(task.data,'wechatFormatGuard'))assertWechatFormatGuardValue(task.data.wechatFormatGuard,frozen);
}
function assertGuardedWechatTask(task:WBRecord){
  if(!Object.prototype.hasOwnProperty.call(task.data,'wechatFormatGuard'))return;
  const frozen=task.data.snapshot as Frozen;
  if(!frozen||hash(frozen)!==task.data.snapshotHash)throw new WorkbenchError(409,'任务冻结内容校验失败。','snapshot_mismatch');
  assertWechatFormatGuard(task,frozen);
}
function connectorTarget(connector:WBRecord){return {baseUrl:connector.data.baseUrl,transport:connector.data.transport,username:connector.data.username||''};}
function sourceNativeId(source:WBRecord,transport:string,platform:string){return transport==='wordpress'&&platform==='wordpress'?str(source.data.remoteId):str(source.data.remoteDraftId);}
function nativeCapability(connection:Connection,frozen:Frozen,operation:'publish'|'update-draft'){
  if(connection.record.data.transport==='wordpress'){capability(connection,frozen,operation==='publish'?'publish':'draft');return;}
  if(operation==='publish'&&connection.record.data.transport==='mcp'&&frozen.platform==='wechat'){tool(connection,'publish_draft');return;}
  if(operation==='publish'&&connection.record.data.transport==='mcp'&&frozen.platform==='x_article'){tool(connection,'publish_article');return;}
  throw new WorkbenchError(409,operation==='update-draft'?'当前连接器不支持更新现有平台草稿；请新建草稿或在原平台编辑。':'此记录是连接器本地草稿或通用 HTTP 草稿，未声明原生继续发布能力；请使用新稿或人工发布。','draft_continuation_unsupported');
}
function draftCapabilities(connection:Connection,frozen:Frozen,result:RecordData){
  const nativeId=connection.record.data.transport==='wordpress'?str(result.remoteId):str(result.remoteDraftId),wordpress=connection.record.data.transport==='wordpress'&&frozen.platform==='wordpress';
  const canPublish=!!nativeId&&(wordpress?connection.capabilities?.actions.includes('publish'):connection.record.data.transport==='mcp'&&(frozen.platform==='wechat'?hasTool(connection,'publish_draft'):frozen.platform==='x_article'?hasTool(connection,'publish_article'):false));
  return {canPublish:!!canPublish,canUpdate:wordpress,nativeId,limitation:canPublish?'继续发布前仍须校验当前稿件与原草稿快照。':'此连接器没有可核验的原生继续发布能力。'};
}
function verifySourceDraft(source:WBRecord,variantId:string,account:WBRecord,connector:WBRecord,frozen:Frozen,operation:'publish'|'update-draft'){
  if(source.data._publicationTrusted!==true||source.data.executionAuthorized!==true||source.data.executionDisabled===true||source.data.status!=='draft'||source.data.action!=='draft')throw new WorkbenchError(409,'来源必须是真实且未停用的平台草稿任务。','invalid_source_draft');
  const original=source.data.snapshot as Frozen;if(!original||hash(original)!==source.data.snapshotHash)throw new WorkbenchError(409,'来源草稿冻结内容校验失败。','snapshot_mismatch');
  assertWechatFormatGuard(source,original);
  if(source.data.variantId!==variantId||source.data.accountId!==account.id||source.data.connectorId!==connector.id||publicationPlatform(source.data.platform)!==frozen.platform||hash(source.data.connectorTarget||{})!==hash(connectorTarget(connector)))throw new WorkbenchError(409,'来源草稿的稿件、账号、平台或连接器目标不一致。','draft_target_mismatch');
  if(original.accountHandle!==frozen.accountHandle||original.accountExternalId!==frozen.accountExternalId)throw new WorkbenchError(409,'账号身份已改变，不能继续操作原草稿。','draft_target_mismatch');
  if(operation==='publish'&&(hash(frozen)!==source.data.snapshotHash||formattedHash(frozen)!==formattedHash(original)||source.data.formattedSnapshotHash&&source.data.formattedSnapshotHash!==formattedHash(frozen)))throw new WorkbenchError(409,'当前正文或平台字段已改变，不能直接发布原草稿；WordPress 可先更新原稿，其他平台请新建草稿或人工处理。','draft_content_changed');
  const remoteId=sourceNativeId(source,str(connector.data.transport),frozen.platform);if(!remoteId)throw new WorkbenchError(409,'来源没有可核验的平台草稿标识，不能继续发布。','draft_remote_id_missing');
  return {remoteId,key:hash({target:connectorTarget(connector),platform:frozen.platform,remoteId,accountHandle:original.accountHandle,accountExternalId:original.accountExternalId})};
}
function wordpressMatches(result:any,payload:RecordData){
  if(typeof result?.title?.raw!=='string'||typeof result?.content?.raw!=='string')return false;
  if(result.title.raw!==payload.title||result.content.raw!==payload.content)return false;
  if(payload.excerpt!==undefined&&result.excerpt?.raw!==payload.excerpt)return false;
  for(const field of ['slug','featured_media','tags','categories'])if(payload[field]!==undefined&&!(Array.isArray(payload[field])&&!(payload[field] as unknown[]).length)&&(result[field]===undefined||hash(result[field])!==hash(payload[field])))return false;return true;
}
async function readNativeWordPress(connection:Connection,id:string,source:WBRecord,operation:'publish'|'update-draft'){
  const result=await request(connection,'/posts/'+encodeURIComponent(id)+'?context=edit',{},false,true);if(remoteIdFromResult(result)!==id)throw new WorkbenchError(502,'WordPress 返回了不同的草稿 ID，未执行写入。','remote_id_mismatch');
  if(!['draft',...(operation==='publish'?['publish']:[])].includes(str(result.status)))throw new WorkbenchError(409,'WordPress 内容不是可继续的原生草稿，请先在平台核验。','remote_not_draft');
  if(operation==='publish'&&source.data.platformDraftPayload&&!wordpressMatches(result,source.data.platformDraftPayload as RecordData))throw new WorkbenchError(409,'WordPress 草稿与保存时内容不一致，或没有返回可核对的原始正文；请先更新草稿或人工核验。','draft_remote_content_changed');return result;
}
async function prepareFromDraft(actor:Actor,body:RecordData,variant:WBRecord,account:WBRecord,frozen:Frozen,formatGuard:ReturnType<typeof wechatFormatGuard>,mediaGuard:WechatMediaGuard|undefined){
  const operation=body.action==='update-draft'?'update-draft':body.action==='publish'?'publish':null;if(!operation)throw new WorkbenchError(400,'已有草稿只能显式继续发布或更新，不能改用普通创建动作。','invalid_draft_action');
  const source=await publicationTask(str(body.fromDraftTaskId),actor);assertTaskOwner(actor,source);const permission=assertPublicationPermission(actor,operation,account);
  if(!account.data.connectorId)throw new WorkbenchError(409,'账号没有发布连接器。','connector_not_configured');const connector=await getRecord('connectors',str(account.data.connectorId),actor),native=verifySourceDraft(source,variant.id,account,connector,frozen,operation),snapshotHash=hash(frozen);
  const identity=hash(operation==='publish'?{nativeKey:native.key,sourceTaskId:source.id,action:'publish-existing-draft'}:{nativeKey:native.key,sourceTaskId:source.id,snapshotHash,action:'update-existing-draft'}),id='publication-'+identity;
  const guard=await nativeDraftState(native.key,source.id);
  if(guard.public_task_id){if(operation==='publish'){const existing=await publicationTask(guard.public_task_id,actor);assertGuardedWechatTask(existing);assertMatchingWechatMedia(existing,mediaGuard);return {item:existing,message:'此原生草稿已有继续发布任务，未重复公开发送。'};}throw new WorkbenchError(409,'此草稿已进入公开发布流程，不能继续更新。','draft_publication_exists',{taskId:guard.public_task_id});}
  try{const existing=await publicationTask(id,actor);if(existing.data.publicationIdentity===identity){assertGuardedWechatTask(existing);assertMatchingWechatMedia(existing,mediaGuard);return {item:existing,message:'已有相同草稿操作，未重复提交。'};}}catch(error){if(!(error instanceof WorkbenchError)||error.status!==404)throw error;}
  if(guard.public_task_id)throw new WorkbenchError(409,'此草稿已进入公开发布流程，不能继续更新。','draft_publication_exists',{taskId:guard.public_task_id});
  if(guard.head_task_id!==source.id)throw new WorkbenchError(409,'此草稿已有新的平台版本，请使用最新草稿任务。','draft_superseded',{taskId:guard.head_task_id});
  if(guard.operation_task_id)throw new WorkbenchError(409,'此草稿有执行中或结果待核验的操作。','draft_operation_pending',{taskId:guard.operation_task_id});
  assertNewWechatTheme(frozen.platform,variant.data.theme);
  if(frozen.platform==='wechat'){
    const original=source.data.snapshot as Frozen,sourceMedia=await verifyWechatMediaTask(source,original,formatPlatform(original).html);
    if(sourceMedia&&hash(sourceMedia.guard)!==hash(mediaGuard))throw new WorkbenchError(409,'来源草稿的私有素材与当前准备内容不一致，请先核验平台草稿。','wechat_media_changed');
  }
  if(formatGuard)assertWechatFormatGuardValue(formatGuard,frozen);
  const connection=await connect(connector);try{nativeCapability(connection,frozen,operation);await verifyXAccount(connection,frozen);if(connector.data.transport==='wordpress')await readNativeWordPress(connection,native.remoteId,source,operation);}finally{await connection.close();}
  const nativeDraft:NativeDraft={...native,sourceTaskId:source.id,sourceSnapshotHash:str(source.data.snapshotHash),operation};let created:WBRecord;
  try{created=await createRecord('tasks',{title:frozen.title||'平台草稿操作',type:'publish',status:'queued',variantId:variant.id,variantRevision:variant.revision,accountId:account.id,platform:frozen.platform,action:operation==='publish'?'publish':'draft',scheduledAt:null,snapshot:frozen,snapshotHash,formattedSnapshotHash:formattedHash(frozen),...(formatGuard?{wechatFormatGuard:formatGuard}:{}),...(mediaGuard?{wechatMediaGuard:mediaGuard}:{}),connectorId:connector.id,connectorRevision:connector.revision,connectorTarget:connectorTarget(connector),fromDraftTaskId:source.id,nativeDraft,createdBy:actor.name,createdById:actor.id,createdByType:actor.type,publicationIdentity:identity,_publicationAuthorization:{actorId:actor.id,actorType:actor.type,scope:permission.scope,accountId:account.id,accountPolicy:str(account.data.agentPublishPolicy)||'manual',action:operation==='publish'?'publish':'draft',snapshotHash},executionAuthorized:true,calls:[],partialResults:[]},taskActor(actor,true),{id,idempotencyKey:id,allowPublicationMutation:true,...((frozen.xRender||hasXRenderImportReview(variant))?{expectedReferences:[{id:variant.id,kind:'variants' as const,revision:variant.revision}]}:{})});}
  catch(error){if(!(error instanceof WorkbenchError)||!['record_exists','idempotency_conflict'].includes(error.code))throw error;created=await publicationTask(id,actor);if(created.data.publicationIdentity!==identity)throw error;}
  assertGuardedWechatTask(created);assertMatchingWechatMedia(created,mediaGuard);if(created.data.createdById!==actor.id)return {item:created,message:'已有同一原生草稿操作，未重复提交。'};return executePublicationTask(created.id,actor);
}
async function noteDraftSuccessor(sourceId:string,actor:Actor,fields:RecordData){for(let attempt=0;attempt<2;attempt++){try{const source=await publicationTask(sourceId,actor);await updateRecord('tasks',source.id,fields,source.revision,taskActor(actor,true),{allowPublicationMutation:true});return;}catch(error){if(!(error instanceof WorkbenchError)||error.code!=='revision_conflict')return;}}}
/** Check an existing WeChat draft's local bindings before opening a connector.
 * executeNativeDraft repeats the check after connecting to catch later changes. */
async function verifyWechatNativeBeforeConnect(task:WBRecord,actor:Actor,frozen:Frozen,native:NativeDraft,account:WBRecord,connector:WBRecord){
  if(frozen.platform!=='wechat')return;
  if(!['publish','update-draft'].includes(native.operation)||!native.key||!native.remoteId||!native.sourceTaskId)throw new WorkbenchError(409,'原生草稿操作元数据无效。','invalid_source_draft');
  const source=await publicationTask(native.sourceTaskId,actor);assertTaskOwner(actor,source);
  const actual=verifySourceDraft(source,str(task.data.variantId),account,connector,frozen,native.operation);
  if(actual.key!==native.key||actual.remoteId!==native.remoteId||source.data.snapshotHash!==native.sourceSnapshotHash)throw new WorkbenchError(409,'原生草稿引用校验失败。','snapshot_mismatch');
  const original=source.data.snapshot as Frozen,sourceMedia=await verifyWechatMediaTask(source,original,formatPlatform(original).html);
  if(sourceMedia&&hash(sourceMedia.guard)!==hash(task.data.wechatMediaGuard||null))throw new WorkbenchError(409,'来源草稿素材与当前任务不一致，请先核验平台草稿。','wechat_media_changed');
}
async function executeNativeDraft(context:Execution,frozen:Frozen,native:NativeDraft){
  if(!['publish','update-draft'].includes(native.operation)||!native.key||!native.remoteId||!native.sourceTaskId)throw new WorkbenchError(409,'原生草稿操作元数据无效。','invalid_source_draft');
  const source=await publicationTask(native.sourceTaskId,context.actor),account=await getRecord('accounts',str(context.task.data.accountId),context.actor);
  if(context.task.data.createdByType==='agent'&&context.task.data.createdById!==source.data.createdById)throw new WorkbenchError(403,'Agent 只能继续自己的草稿。','publication_actor_mismatch');
  const actual=verifySourceDraft(source,str(context.task.data.variantId),account,context.connection.record,frozen,native.operation);if(actual.key!==native.key||actual.remoteId!==native.remoteId||source.data.snapshotHash!==native.sourceSnapshotHash)throw new WorkbenchError(409,'原生草稿引用校验失败。','snapshot_mismatch');
  nativeCapability(context.connection,frozen,native.operation);await verifyXAccount(context.connection,frozen);await claimNativeDraft(native.key,source.id,context.task.id,native.operation);
  await checkpoint(context,{remoteDraftId:native.remoteId,...(context.connection.record.data.transport==='wordpress'?{remoteId:native.remoteId}:{})});
  if(native.operation==='publish')await noteDraftSuccessor(source.id,context.actor,{nativePublicationTaskId:context.task.id});
  if(context.connection.record.data.transport==='wordpress'){
    const observed=await readNativeWordPress(context.connection,native.remoteId,source,native.operation);
    if(native.operation==='publish'&&observed.status==='publish'){await completeNativeDraft(native.key,context.task.id,native.operation);return {status:'published',remoteId:native.remoteId,resultUrl:remoteURL(observed,'link','url'),message:'WordPress 已确认该原生内容公开，未重复发送发布请求。'};}
    const payload=native.operation==='update-draft'?await wordPressPayload(context,frozen,'draft'):{status:'publish'};
    await checkpoint(context,{stage:native.operation,remoteWriteStartedAt:new Date().toISOString(),remoteWriteOutcome:'pending',...(native.operation==='update-draft'?{platformDraftPayload:payload}:{})});
    const result=await request(context.connection,'/posts/'+encodeURIComponent(native.remoteId),{method:'POST',headers:{'Idempotency-Key':context.task.id},body:JSON.stringify(payload)},true,true);if(remoteIdFromResult(result)!==native.remoteId)throw new RemoteFailure('WordPress 写入返回的 ID 不匹配，需要核验。',true);
    let checked:any;try{checked=await request(context.connection,'/posts/'+encodeURIComponent(native.remoteId)+'?context=edit',{},false,true);}catch{throw new RemoteFailure('WordPress 已有写入请求，但读回失败，请先核验原内容。',true);}if(remoteIdFromResult(checked)!==native.remoteId)throw new RemoteFailure('WordPress 读回 ID 不匹配，需要核验。',true);
    if(native.operation==='update-draft'){
      if(checked.status!=='draft')throw new RemoteFailure('WordPress 更新后未保持草稿状态，请人工核验。',true);await completeNativeDraft(native.key,context.task.id,native.operation);await noteDraftSuccessor(source.id,context.actor,{supersededByDraftTaskId:context.task.id});return {status:'draft',remoteId:native.remoteId,remoteDraftId:native.remoteId,message:'已更新原 WordPress 草稿并读回同一 ID；原工作台快照保留。'};
    }
    if(checked.status!=='publish')return {status:'submitted',remoteId:native.remoteId,message:'WordPress 已接受原草稿发布，但读回尚未确认公开。'};await completeNativeDraft(native.key,context.task.id,native.operation);return {status:'published',remoteId:native.remoteId,resultUrl:remoteURL(checked,'link','url'),message:'WordPress 已确认原草稿公开，未创建新文章。'};
  }
  const result=await call(context,'publish-existing-draft',frozen.platform==='wechat'?'publish_draft':'publish_article',frozen.platform==='wechat'?{media_id:native.remoteId,confirmed:true}:{article_id:native.remoteId});
  const id=frozen.platform==='wechat'?remoteId(result,'publish_id','publishId','article_id','id'):remoteId(result,'post_id','id');
  if(!id&&frozen.platform==='x_article'){const articleId=remoteId(result,'article_id')||native.remoteId;if(articleId!==native.remoteId)throw new RemoteFailure('X 返回的文章标识与原草稿不同，需要核验。',true);await completeNativeDraft(native.key,context.task.id,native.operation);return {status:'submitted',remoteDraftId:native.remoteId,remoteId:articleId,remoteKind:'article',message:'X 已接收原文章草稿的发布请求，尚未取得公开帖文标识。'};}
  if(!id)throw new RemoteFailure('平台没有返回继续发布的可追踪标识，请核验原草稿。',true);
  await completeNativeDraft(native.key,context.task.id,native.operation);return {status:frozen.platform==='wechat'?'submitted':'published',remoteDraftId:native.remoteId,remoteId:id,resultUrl:remoteURL(result,'public_url','status_url','url','article_url'),...(frozen.platform==='x_article'?{remoteKind:'article'}:{}),message:frozen.platform==='wechat'?'微信已接收原草稿发布，公开结果仍待核验。':'X 已返回原文章草稿的公开发布标识。'};
}
export async function preparePublication(actor:Actor,body:RecordData,batchExpected?:{snapshotHash:string;projectId:string;projectRevision:number;accountRevision:number;connectorId:string;connectorRevision:number;wechatFormatGuard?:unknown;wechatMediaGuard?:unknown}){
  const action=str(body.action);if(!['draft','publish','schedule','manual','update-draft'].includes(action))throw new WorkbenchError(400,'请选择有效发布动作。','invalid_action');
  if(actor.type!=='owner')assertScope(actor,action==='publish'||action==='schedule'?'publish:execute':'publish:draft');
  const variant=await getRecord('variants',str(body.variantId),actor),account=await getRecord('accounts',str(body.accountId),actor);
  const permission=assertPublicationPermission(actor,action,account),tasksActor=taskActor(actor,true);
  if(variant.revision!==Number(body.revision))throw new WorkbenchError(409,'稿件已有新修订，请刷新后再发布。','revision_conflict');
  const imported=variant.data.editorImport;if(action!=='manual'&&imported&&typeof imported==='object'&&!Array.isArray(imported)&&(imported as RecordData).requiresMaterials===true)throw new WorkbenchError(409,'此平台稿仍有迁入素材待补或待复核；请在创作中心保存正文并明确确认素材后，再准备平台草稿或发布。人工发布待办仍可创建。','publication_materials_required');
  if(account.data.enabled===false)throw new WorkbenchError(409,'目标账号已停用。');
  const platform=publicationPlatform(variant.data.platform),accountPlatform=publicationPlatform(account.data.platform);
  if(platform==='x_article'&&action!=='manual')assertXRenderImportReview(variant);
  if(accountPlatform&&accountPlatform!==platform&&!(accountPlatform==='x_post'&&platform.startsWith('x_'))&&!(platform==='manual'&&action==='manual'))throw new WorkbenchError(409,'稿件平台与所选账号不一致。','platform_mismatch');
  const frozen=freezeVariant(variant,account);
  if(batchExpected){
    if(actor.type!=='owner'||variant.data.projectId!==batchExpected.projectId||account.revision!==batchExpected.accountRevision)throw new WorkbenchError(409,'批次中的稿件或账号已变化，请重新准备。','batch_reference_changed');
  }
  if(platform==='x_article'&&action!=='manual'){
    if(!frozen.title.trim())throw new WorkbenchError(400,'X 文章标题不能为空。','invalid_platform_content');
    if(convert(frozen.body).nodes.some(node=>node.kind==='render'))assertScope(actor,'assets:read');
    const validated=await validateXRender(frozen.body,variant.data.xRender);if(validated.mapping)frozen.xRender=validated.mapping;
  }
  if(batchExpected&&hash(frozen)!==batchExpected.snapshotHash)throw new WorkbenchError(409,'批次中的冻结内容已变化，请重新准备。','batch_reference_changed');
  const formatted=formatPlatform(frozen);if(formatted.issues.some(x=>x.severity==='error')&&action!=='manual')throw new WorkbenchError(400,'稿件未通过平台检查：'+formatted.issues.filter(x=>x.severity==='error').map(x=>x.message).join(' '),'invalid_platform_content');
  assertWechatContentPreserved(frozen,formatted.html,action!=='manual');
  const formatGuard=wechatFormatGuard(frozen,formatted);
  let mediaGuard:WechatMediaGuard|undefined;
  if(platform==='wechat'&&action!=='manual'){
    if(batchExpected&&!Object.hasOwn(batchExpected,'wechatMediaGuard')&&wechatPrivateMedia(frozen,formatted.html).length)throw new WorkbenchError(409,'历史批次未冻结私有素材；请核验原任务并重新准备。','wechat_media_unverified');
    mediaGuard=(await captureWechatMedia(frozen,formatted.html,batchExpected&&Object.hasOwn(batchExpected,'wechatMediaGuard')?batchExpected.wechatMediaGuard:undefined)).guard;
  }
  if(batchExpected&&Object.prototype.hasOwnProperty.call(batchExpected,'wechatFormatGuard'))assertWechatFormatGuardValue(batchExpected.wechatFormatGuard,frozen);
  if(body.fromDraftTaskId)return prepareFromDraft(actor,body,variant,account,frozen,formatGuard,mediaGuard);
  if(action==='update-draft')throw new WorkbenchError(400,'更新平台草稿必须明确 fromDraftTaskId。','source_draft_required');
  let scheduledAt:string|null=null,scheduleTimezone:string|null=null,scheduleLocalTime:string|null=null;
  if(action==='schedule'){
    const date=new Date(str(body.scheduledAt));if(!Number.isFinite(date.getTime())||date.getTime()<=Date.now())throw new WorkbenchError(400,'排期需要有效的未来时间。','invalid_schedule');scheduledAt=date.toISOString();
    try{
      scheduleTimezone=str(account.data.timezone)||'UTC';scheduleLocalTime=zonedInput(scheduledAt,scheduleTimezone);
      if(body.scheduleLocalTime){const supplied=zonedInputToUTC(str(body.scheduleLocalTime),scheduleTimezone,body.scheduleDisambiguation==='earlier'?'earlier':body.scheduleDisambiguation==='later'?'later':undefined);if(supplied!==scheduledAt)throw new Error('所选账号当地时间与执行时间不一致，请重新确认排期。');}
    }catch(error){throw new WorkbenchError(400,error instanceof Error?error.message:'账号时区或排期无效。','invalid_schedule');}
  }
  const snapshotHash=hash(frozen),effectiveAction=action==='schedule'?'publish':action;
  // Connector rotation must not turn a previously completed publication into a new write.
  const identity=hash({variantId:variant.id,revision:variant.revision,accountId:account.id,action,effectiveAction,scheduledAt});
  const taskId='publication-'+identity;
  let connector:WBRecord|undefined;
  if(batchExpected){
    const project=await getRecord('projects',batchExpected.projectId,actor);if(project.revision!==batchExpected.projectRevision)throw new WorkbenchError(409,'批次中的项目已变化，请重新准备。','batch_reference_changed');
    if(batchExpected.connectorId){connector=await getRecord('connectors',batchExpected.connectorId,actor);if(connector.revision!==batchExpected.connectorRevision)throw new WorkbenchError(409,'批次中的连接器已变化，请重新准备。','batch_reference_changed');}
  }
  // A confirmed batch must never restart a pre-existing task. Its outcome may
  // be in flight or unknown; the owner can inspect that task explicitly.
  if(batchExpected){try{const existing=await publicationTask(taskId,actor);if(existing.data.publicationIdentity!==identity||existing.data.snapshotHash!==snapshotHash)throw new WorkbenchError(409,'相同版本已有不同发布快照，请核验已有任务。','publication_identity_conflict');assertGuardedWechatTask(existing);return {item:existing,message:'已有相同发布任务，请在发布管理核验；未再次执行。'};}catch(error){if(!(error instanceof WorkbenchError)||error.status!==404)throw error;}}
  // Reusing the deterministic task is also needed for historical tasks whose
  // original idempotency fingerprint did not include the new format guard.
  // Check any existing guard before capability discovery or a retry.
  if(!batchExpected&&platform==='wechat'){
    let existing:WBRecord|undefined;
    try{existing=await publicationTask(taskId,actor);}catch(error){if(!(error instanceof WorkbenchError)||error.status!==404)throw error;}
    if(existing){
      if(existing.data.publicationIdentity!==identity||existing.data.snapshotHash!==snapshotHash)throw new WorkbenchError(409,'相同版本已有不同发布快照，请核验已有任务。','publication_identity_conflict');
      if(existing.data._publicationTrusted!==true||existing.data.executionAuthorized!==true||existing.data.executionDisabled===true)throw new WorkbenchError(409,'此记录没有有效的发布执行授权，请重新准备发布任务。','publication_not_authorized');
      assertGuardedWechatTask(existing);
      assertMatchingWechatMedia(existing,mediaGuard);
      if(action!=='manual'){
        const currentConnectorId=str(account.data.connectorId);
        if(!currentConnectorId||existing.data.connectorId!==currentConnectorId)throw new WorkbenchError(409,'已有任务的连接器与当前账号不一致，请先核验原任务。','connector_changed');
        const currentConnector=await getRecord('connectors',currentConnectorId,actor);
        if(existing.data.connectorRevision!==currentConnector.revision||existing.data.connectorTarget&&hash(existing.data.connectorTarget)!==hash(connectorTarget(currentConnector)))throw new WorkbenchError(409,'已有任务的连接器配置已改变，请先核验原任务。','connector_changed');
      }
      if(existing.data.createdById!==actor.id)return {item:existing,message:'相同稿件版本已有发布任务，未重复创建或提交。'};
      if(action==='manual'||scheduledAt)return {item:existing,message:action==='manual'?'人工发布任务已保存。':'排期已保存，由工作台执行。'};
      return executePublicationTask(existing.id,actor);
    }
  }
  if(!batchExpected)assertNewWechatTheme(platform,variant.data.theme);
  if(action!=='manual'){
    if(!account.data.connectorId)throw new WorkbenchError(409,'账号尚未关联发布连接器。','connector_not_configured');connector=connector||await getRecord('connectors',str(account.data.connectorId),actor);if(frozen.xRender&&connector.data.transport!=='mcp')throw new WorkbenchError(409,'X 文章派生图片需要支持媒体上传的 MCP 连接器。','x_render_transport_unsupported');
    if(batchExpected&&(connector.id!==batchExpected.connectorId||connector.revision!==batchExpected.connectorRevision))throw new WorkbenchError(409,'批次中的连接器已变化，请重新准备。','batch_reference_changed');
    if(formatGuard)assertWechatFormatGuardValue(formatGuard,frozen);
    const connection=await connect(connector);try{capability(connection,frozen,action==='schedule'?'publish':action);}finally{await connection.close();}
  }
  if(batchExpected&&(String(connector?.id||'')!==batchExpected.connectorId||Number(connector?.revision||0)!==batchExpected.connectorRevision))throw new WorkbenchError(409,'批次中的连接器已变化，请重新准备。','batch_reference_changed');
  let created:WBRecord;
  try{created=await createRecord('tasks',{title:frozen.title||'发布任务',type:'publish',status:action==='manual'?'manual':scheduledAt?'scheduled':'queued',variantId:variant.id,variantRevision:variant.revision,accountId:account.id,platform,action:effectiveAction,scheduledAt,scheduleTimezone,scheduleLocalTime,snapshot:frozen,snapshotHash,...(formatGuard?{wechatFormatGuard:formatGuard}:{}),...(platform==='wechat'&&action==='manual'?{manualWechatHtml:formatted.html}:{}),...(mediaGuard?{wechatMediaGuard:mediaGuard}:platform==='wechat'&&action==='manual'?{wechatMediaStatus:'manual-unfrozen'}:{}),connectorId:connector?.id||'',connectorRevision:connector?.revision||0,connectorTarget:connector?{baseUrl:connector.data.baseUrl,transport:connector.data.transport,username:connector.data.username||''}:null,createdBy:actor.name,createdById:actor.id,createdByType:actor.type,publicationIdentity:identity,_publicationAuthorization:{actorId:actor.id,actorType:actor.type,scope:permission.scope,accountId:account.id,accountPolicy:str(account.data.agentPublishPolicy)||'manual',action:effectiveAction,snapshotHash},executionAuthorized:true,calls:[],partialResults:[]},tasksActor,{id:taskId,idempotencyKey:taskId,allowPublicationMutation:true,...(batchExpected?{rejectIdempotencyReplay:true,expectedReferences:[{id:variant.id,kind:'variants' as const,revision:variant.revision},{id:account.id,kind:'accounts' as const,revision:batchExpected.accountRevision},{id:batchExpected.projectId,kind:'projects' as const,revision:batchExpected.projectRevision},...(connector?[{id:connector.id,kind:'connectors' as const,revision:batchExpected.connectorRevision}]:[])]}:((frozen.xRender||hasXRenderImportReview(variant))?{expectedReferences:[{id:variant.id,kind:'variants' as const,revision:variant.revision}]}:{}))});}
  catch(error){
    if(!(error instanceof WorkbenchError)||!(error.code==='record_exists'||batchExpected&&error.code==='idempotency_conflict'))throw error;
    created=await publicationTask(taskId,actor);
    if(created.data.publicationIdentity!==identity||created.data.snapshotHash!==snapshotHash)throw new WorkbenchError(409,'相同版本已有不同发布快照，请核验已有任务。','publication_identity_conflict');
    assertMatchingWechatMedia(created,mediaGuard);
    if(batchExpected)return {item:created,message:'已有相同发布任务，请在发布管理核验；未再次执行。'};
  }
  const item=await publicationTask(created.id,actor);
  if(platform==='wechat')assertGuardedWechatTask(item);
  assertMatchingWechatMedia(item,mediaGuard);
  if(item.data.createdById!==actor.id)return {item,message:'相同稿件版本已有发布任务，未重复创建或提交。'};
  if(action==='manual'||scheduledAt)return {item,message:action==='manual'?'人工发布任务已保存。':'排期已保存，由工作台执行。'};
  return executePublicationTask(item.id,actor);
}
export async function executePublicationTask(taskId:string,actor:Actor){
  assertTaskEntry(actor);let task=await publicationTask(taskId,actor);assertTaskOwner(actor,task);
  if(actor.type!=='owner')assertPublicationPermission(actor,str(task.data.action),await getRecord('accounts',str(task.data.accountId),actor));
  const tasksActor=taskActor(actor,true);
  if(task.data._publicationTrusted!==true||task.data.executionAuthorized!==true||task.data.executionDisabled===true)throw new WorkbenchError(409,'此记录没有有效的发布执行授权，请重新准备发布任务。','publication_not_authorized');
  if(!['queued','scheduled'].includes(str(task.data.status)))return {item:task,message:task.data.status==='uncertain'?'远端结果待核验，禁止直接重发。':'已有任务结果或正在执行，未重复提交。'};
  if(task.data.scheduledAt&&Date.parse(str(task.data.scheduledAt))>Date.now())return {item:task,message:'尚未到执行时间。'};
  try{task=await updateRecord('tasks',task.id,{status:'running',startedAt:new Date().toISOString()},task.revision,tasksActor,{allowPublicationMutation:true});}catch(error){if(error instanceof WorkbenchError&&error.code==='revision_conflict')return {item:await publicationTask(taskId,actor),message:'任务已由其他执行者接手。'};throw error;}
  let connection:Connection|undefined;
  const context:Execution={task,actor,connection:null as unknown as Connection,checkpoint:async patch=>{task=await updateRecord('tasks',task.id,patch,task.revision,tasksActor,{allowPublicationMutation:true});context.task=task;}};
  try{
    const frozen=task.data.snapshot as Frozen;if(!frozen||hash(frozen)!==task.data.snapshotHash)throw new WorkbenchError(409,'任务冻结内容校验失败。','snapshot_mismatch');
    assertWechatFormatGuard(task,frozen);
    if(frozen.platform==='wechat'){const html=formatPlatform(frozen).html;assertWechatContentPreserved(frozen,html);context.wechatMedia=await verifyWechatMediaTask(task,frozen,html);}
    if(frozen.platform==='x_article'&&convert(frozen.body).nodes.some(node=>node.kind==='render'))assertScope(actor,'assets:read');
    const render=frozen.platform==='x_article'?await validateXRender(frozen.body,frozen.xRender):undefined;
    const account=await getRecord('accounts',str(task.data.accountId),actor);if(account.data.enabled===false||account.data.connectorId!==task.data.connectorId)throw new WorkbenchError(409,'账号已停用或关联连接器已改变，未执行发布。','account_changed');
    frozenPermission(task,account);
    const connector=await getRecord('connectors',str(task.data.connectorId),actor);if(connector.revision!==task.data.connectorRevision)throw new WorkbenchError(409,'连接器配置已改变，请核对后重新准备发布任务。','connector_changed');if(frozen.xRender&&connector.data.transport!=='mcp')throw new WorkbenchError(409,'X 文章派生图片需要支持媒体上传的 MCP 连接器。','x_render_transport_unsupported');
    const native=task.data.nativeDraft as NativeDraft|undefined;if(native)await verifyWechatNativeBeforeConnect(task,actor,frozen,native,account,connector);
    connection=await connect(connector);context.connection=connection;
    if(native)nativeCapability(connection,frozen,native.operation);else capability(connection,frozen,str(task.data.action));
    const result=native?await executeNativeDraft(context,frozen,native):connection.record.data.transport==='mcp'?await executeMCP(context,frozen,str(task.data.action),render):await executeHTTP(context,frozen,str(task.data.action));
    await checkpoint(context,{...result,remoteWriteOutcome:'completed',requiresVerification:result.status==='submitted',...(result.status==='draft'?{draftCapabilities:draftCapabilities(connection,frozen,result),formattedSnapshotHash:formattedHash(frozen)}:{}),...(result.status==='published'?{verificationSource:'platform'}:{}),finishedAt:new Date().toISOString()});return {item:task,message:result.message};
  }catch(error){
    const nativeWriteObserved=!!task.data.nativeDraft&&(!!task.data.remoteWriteStartedAt||(Array.isArray(task.data.calls)&&task.data.calls.some((entry:any)=>entry.status==='completed')));
    const uncertain=error instanceof RemoteFailure?error.uncertain:!(error instanceof WorkbenchError)||nativeWriteObserved;
    const message=cleanError(error,connection?.secrets||{});
    await checkpoint(context,{status:uncertain?'uncertain':'failed',message,finishedAt:new Date().toISOString(),requiresVerification:uncertain,...(task.data.remoteWriteStartedAt?{remoteWriteOutcome:uncertain?'unknown':task.data.remoteWriteOutcome==='pending'?'rejected':task.data.remoteWriteOutcome}:{})});return {item:task,message};
  }finally{await connection?.close();}
}

export async function inspectPublishingConnector(actor:Actor,id:string){
  requireOwner(actor);const record=await getRecord('connectors',id,actor);let connection:Connection|undefined;
  try{
    connection=await connect(record);
    let identity:any=connection.capabilities?.identity;
    if(connection.client&&connection.tools.some(item=>item.name==='get_me'||item.name.endsWith('_get_me'))){const me=await invoke(connection,'get_me',{});identity={id:remoteId(me,'id'),username:str(value(me,'username')),name:str(value(me,'name'))};}
    const raw=connection.capabilities;
    const capabilities=raw?{protocol:str(raw.protocol),platforms:Array.isArray(raw.platforms)?raw.platforms.filter((x:unknown)=>typeof x==='string').slice(0,100):[],actions:Array.isArray(raw.actions)?raw.actions.filter((x:unknown)=>typeof x==='string').slice(0,100):[]}:undefined;
    return {connected:true,transport:record.data.transport,tools:connection.tools.map(item=>item.name),...(identity?{identity}:{}),...(capabilities?{capabilities}:{}),message:connection.client?'MCP 已完成初始化、工具发现'+(identity?'与账号读取。':'。'):record.data.transport==='wordpress'?'WordPress 账号与文章写入权限已核验。':'HTTP 发布能力契约已核验。'};
  }catch(error){if(error instanceof WorkbenchError)throw error;throw new WorkbenchError(502,cleanError(error,connection?.secrets||{}),'connector_unreachable');}finally{await connection?.close();}
}

const hasTool=(connection:Connection,name:string)=>connection.tools.filter(item=>item.name===name||item.name.endsWith('_'+name)).length===1;
const safeToRetry=(task:WBRecord)=>{
  const native=task.data.nativeDraft as NativeDraft|undefined,knownNative=!!native&&(!task.data.remoteId||task.data.remoteId===native.remoteId)&&(!task.data.remoteDraftId||task.data.remoteDraftId===native.remoteId);
  return task.data.status==='failed'&&!task.data.requiresVerification&&(knownNative||!task.data.remoteId&&!task.data.remoteDraftId)&&!(Array.isArray(task.data.partialResults)&&task.data.partialResults.length)&&!Object.keys((task.data.uploads as object)||{}).length&&(!task.data.remoteWriteStartedAt||task.data.remoteWriteOutcome==='rejected')&&(!Array.isArray(task.data.calls)||task.data.calls.every((call:any)=>['not_sent','rejected'].includes(call.status)));
};
async function taskConnection(task:WBRecord,actor:Actor){
  const connector=await getRecord('connectors',str(task.data.connectorId),actor),target={baseUrl:connector.data.baseUrl,transport:connector.data.transport,username:connector.data.username||''};
  if(connector.revision!==task.data.connectorRevision&&(!task.data.connectorTarget||hash(task.data.connectorTarget)!==hash(target)))throw new WorkbenchError(409,'连接器的目标服务已改变，不能使用原任务的远端标识查询或重试。','connector_changed');
  return {connector,connection:await connect(connector)};
}
function observedState(result:any){const raw=str(value(result,'status','state'));return ['publish','published'].includes(raw)?'published':['draft','private','pending'].includes(raw)?'draft':['failed','rejected'].includes(raw)?'failed':'';}

/** Explicit authorized actions; never resolve an unknown first result with a second write. */
export async function publicationAction(actor:Actor,input:RecordData){
  const action=str(input.action);
  if(action==='get')return {item:await getPublicationTask(actor,str(input.taskId)),message:'已读取发布任务。'};
  if(action==='manual-result')requireOwner(actor);else if(action==='check-result')assertPublicationPermission(actor,'read');else if(['cancel','retry'].includes(action))assertTaskEntry(actor);else throw new WorkbenchError(400,'任务操作不受支持。','invalid_publication_action');
  let task=await publicationTask(str(input.taskId),actor);
  if(['cancel','retry'].includes(action)){assertTaskOwner(actor,task);if(actor.type!=='owner')assertPublicationPermission(actor,str(task.data.action),await getRecord('accounts',str(task.data.accountId),actor));}
  if(input.revision!==undefined&&Number(input.revision)!==task.revision)throw new WorkbenchError(409,'任务状态已更新，请刷新后再操作。','revision_conflict');
  const update=async(patch:RecordData)=>{task=await updateRecord('tasks',task.id,patch,task.revision,taskActor(actor,true),{allowPublicationMutation:true});return task;};
  if(input.action==='cancel'){
    if(!['queued','scheduled','manual','failed'].includes(str(task.data.status)))throw new WorkbenchError(409,'运行中、结果待核验或已提交的任务不能直接取消。','cannot_cancel');
    await update({status:'cancelled',cancelledAt:new Date().toISOString(),cancelledBy:actor.id,message:'此工作台任务已取消；未调用平台删除操作。'});return {item:task,message:str(task.data.message)};
  }
  if(input.action==='manual-result'){
    if(['running','published','cancelled'].includes(str(task.data.status)))throw new WorkbenchError(409,'此任务当前不能回填人工结果。','cannot_complete_manually');
    const url=endpoint(str(input.resultUrl)),businessDate=str(input.businessDate)||str(input.publishedAt).slice(0,10);
    if(!/^\d{4}-\d{2}-\d{2}$/.test(businessDate)||!Number.isFinite(Date.parse(businessDate+'T00:00:00Z'))||new Date(businessDate+'T00:00:00Z').toISOString().slice(0,10)!==businessDate)throw new WorkbenchError(400,'请填写有效的实际发布业务日期。','invalid_publication_date');
    let publishedAt:string|null=null;if(input.publishedAt){const date=new Date(str(input.publishedAt));if(!Number.isFinite(date.getTime())||date.getTime()>Date.now()+300000)throw new WorkbenchError(400,'实际发布时间无效或尚未到达。','invalid_publication_date');publishedAt=date.toISOString();}
    await update({status:'published',source:'manual',verificationSource:'manual',verifiedBy:actor.id,verifiedByName:actor.name,verifiedAt:new Date().toISOString(),requiresVerification:false,resultUrl:url.href,businessDate,publishedAt,message:'已按人工回填记录发布结果，平台未自动核验。'});return {item:task,message:str(task.data.message)};
  }
  if(input.action==='retry'){
    if(task.data._publicationTrusted!==true||task.data.executionAuthorized!==true||task.data.executionDisabled===true||!safeToRetry(task))throw new WorkbenchError(409,'此任务已有成功、未知或部分远端结果，不能直接重试，请先核验。','unsafe_retry');
    assertGuardedWechatTask(task);
    const native=task.data.nativeDraft as NativeDraft|undefined,frozen=task.data.snapshot as Frozen;
    if(frozen?.platform==='wechat')await verifyWechatMediaTask(task,frozen,formatPlatform(frozen).html);
    if(native&&frozen?.platform==='wechat')await verifyWechatNativeBeforeConnect(task,actor,frozen,native,await getRecord('accounts',str(task.data.accountId),actor),await getRecord('connectors',str(task.data.connectorId),actor));
    const {connector,connection}=await taskConnection(task,actor);try{const native=task.data.nativeDraft as NativeDraft|undefined;if(native)nativeCapability(connection,task.data.snapshot as Frozen,native.operation);else capability(connection,task.data.snapshot as Frozen,str(task.data.action));}finally{await connection.close();}
    await update({status:'queued',connectorRevision:connector.revision,requiresVerification:false,message:'已按安全重试要求重新排入执行。',retryCount:Number(task.data.retryCount||0)+1,scheduledAt:null,...(actor.type==='owner'?{_publicationOwnerApproval:{actorType:'owner',actorId:actor.id,accountId:task.data.accountId,snapshotHash:task.data.snapshotHash,action:task.data.action,at:new Date().toISOString()}}:{})});
    return executePublicationTask(task.id,actor);
  }
  if(input.action!=='check-result')throw new WorkbenchError(400,'任务操作不受支持。','invalid_publication_action');
  if(task.data.status==='running')throw new WorkbenchError(409,'任务仍在执行，请待本次执行结束后再查询结果。','task_running');
  if(!task.data.connectorId)return {item:task,message:'此任务没有自动查询连接器，请人工核验并回填结果。'};
  let connection:Connection|undefined;const checkedAt=new Date().toISOString();
  try{
    ({connection}=await taskConnection(task,actor));let result:any,state='',url='',remoteId='',message='连接器未提供此任务的可核验查询能力，保留当前状态。';
    const frozen=task.data.snapshot as Frozen,transport=connection.record.data.transport;
    if(transport==='wordpress'&&task.data.remoteId){
      result=await request(connection,'/posts/'+encodeURIComponent(str(task.data.remoteId))+'?context=edit',{},false,true);remoteId=remoteIdFromResult(result);
      if(remoteId!==str(task.data.remoteId))throw new WorkbenchError(502,'WordPress 查询返回了不匹配的内容标识。','remote_id_mismatch');state=observedState(result);url=remoteURL(result,'link','url');message=state==='published'?'WordPress 已确认文章公开。':state==='draft'?'WordPress 已确认文章仍为草稿。':'WordPress 尚未返回公开状态。';
      const native=task.data.nativeDraft as NativeDraft|undefined;
      if(native?.operation==='publish'&&state==='published')await completeNativeDraft(native.key,task.id,'publish');
      if(native?.operation==='update-draft'&&state==='draft'&&task.data.status!=='draft'){
        if(task.data.platformDraftPayload&&wordpressMatches(result,task.data.platformDraftPayload as RecordData)){await completeNativeDraft(native.key,task.id,'update-draft');await noteDraftSuccessor(native.sourceTaskId,actor,{supersededByDraftTaskId:task.id});message='WordPress 已读回与本次更新一致的原始草稿内容。';}
        else{state='';message='WordPress 仍为草稿，但无法证明本次更新内容已保存，继续保留待核验状态。';}
      }
    }else if(transport==='http'&&task.data.remoteId){
      result=await request(connection,'/publications/'+encodeURIComponent(str(task.data.remoteId)));remoteId=remoteIdFromResult(result);
      if(remoteId!==str(task.data.remoteId))throw new WorkbenchError(502,'HTTP 查询返回了不匹配的内容标识。','remote_id_mismatch');state=observedState(result);url=remoteURL(result,'url','public_url');message=state==='published'?'发布服务已确认公开结果。':'发布服务查询完成，结果按返回状态记录。';
    }else if(transport==='mcp'&&frozen?.platform==='wechat'&&task.data.remoteId&&hasTool(connection,'get_publish_status')){
      result=await invoke(connection,'get_publish_status',{publish_id:task.data.remoteId});state=observedState(result);remoteId=str(task.data.remoteId);url=remoteURL(result,'url','article_url','public_url');
      message=state==='published'?'连接器已明确确认图文公开。':'微信查询尚未给出明确的公开状态，继续保留待核验。';
    }else if(transport==='mcp'&&frozen?.platform.startsWith('x_')&&task.data.remoteKind!=='article'&&hasTool(connection,'get_post')){
      const known=Array.isArray(task.data.partialResults)&&task.data.partialResults.length?task.data.partialResults as any[]:task.data.remoteId?[{index:0,remoteId:task.data.remoteId,resultUrl:task.data.resultUrl}]:[];
      const checks:any[]=[];
      for(const item of known){const observed=await invoke(connection,'get_post',{post_id:item.remoteId}),id=remoteIdFromResult(observed);if(id!==item.remoteId)throw new WorkbenchError(502,'X 查询返回的帖子标识不匹配。','remote_id_mismatch');checks.push({index:item.index,remoteId:id,checkedAt});}
      if(checks.length){const total=frozen.platform==='x_thread'?formatPlatform(frozen).posts?.length||1:1;await update({partialChecks:checks});if(checks.length===total){state='published';remoteId=known[0].remoteId;url=str(known[0].resultUrl)||'https://x.com/i/status/'+encodeURIComponent(remoteId);message='X 已返回全部目标帖子的读取结果。';}else message='已确认 '+checks.length+'/'+total+' 条帖子；其余内容未确认，不会自动补发。';}
    }
    await update({lastCheckedAt:checkedAt,lastCheckedBy:actor.id,message,...(state?{status:state,verificationSource:'platform',requiresVerification:false}:{}) ,...(url?{resultUrl:url}:{})});return {item:task,message};
  }catch(error){const message=cleanError(error,connection?.secrets||{});await update({lastCheckedAt:checkedAt,lastCheckError:message,message:'结果查询受阻：'+message});return {item:task,message:str(task.data.message)};}finally{await connection?.close();}
}
function remoteIdFromResult(result:any){return remoteId(result,'id','publicationId','post_id');}
