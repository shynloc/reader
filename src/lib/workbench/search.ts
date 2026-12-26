import {assertScope} from './auth';
import {WorkbenchError} from './errors';
import {getRecord,getRecordSecrets,listRecords} from './records';
import {withExecutionBudget} from './execution-runner';
import type {Actor,WBRecord} from './types';

export type WebSearchResult={title:string;url:string;summary:string;publishedAt?:string};
export type WebSearchResponse={results:WebSearchResult[];serviceId:string};
export const MAX_SEARCH_RESPONSE_BYTES=2_000_000;
const providers=new Set(['tavily','brave','searxng','custom']);
const text=(value:unknown)=>typeof value==='string'?value:'';
const defaults:Record<string,string>={tavily:'https://api.tavily.com/search',brave:'https://api.search.brave.com/res/v1/web/search'};
function endpoint(service:WBRecord,provider:string){
  const configured=text(service.data.baseUrl)||defaults[provider];if(!configured)throw new WorkbenchError(409,'请先填写搜索服务地址。','search_endpoint_required');
  let url:URL;try{url=new URL(configured);}catch{throw new WorkbenchError(400,'搜索服务地址无效。','search_endpoint_invalid');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||[...url.searchParams.keys()].some(key=>/^(key|api[_-]?key|access[_-]?token|token|secret|password)$/i.test(key)))throw new WorkbenchError(400,'搜索服务地址不能携带凭据，请使用独立密钥字段。','search_endpoint_invalid');
  url.hash='';
  if(url.pathname==='/'){
    if(provider==='tavily')url.pathname='/search';
    if(provider==='brave')url.pathname='/res/v1/web/search';
    if(provider==='searxng')url.pathname='/search';
  }
  return url;
}
function redactor(secrets:string[]){
  const values=[...new Set(secrets.filter(Boolean).flatMap(secret=>[secret,encodeURIComponent(secret)]))].sort((a,b)=>b.length-a.length);
  return (value:string)=>{let safe=value;for(const secret of values)safe=safe.split(secret).join('[已隐藏凭据]');return safe;};
}
async function responseJSON(response:Response){
  if(Number(response.headers.get('content-length')||0)>MAX_SEARCH_RESPONSE_BYTES){await response.body?.cancel();throw new WorkbenchError(502,'搜索响应超过2MB限制。','search_response_too_large');}
  const type=response.headers.get('content-type')||'';
  if(!/(?:application\/(?:[a-z0-9.-]+\+)?json)(?:;|$)/i.test(type)){await response.body?.cancel();throw new WorkbenchError(502,'搜索服务未返回 JSON，请检查服务配置。','search_invalid_response');}
  const reader=response.body?.getReader();if(!reader)throw new WorkbenchError(502,'搜索服务返回空响应。','search_invalid_response');
  const chunks:Uint8Array[]=[];let size=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_SEARCH_RESPONSE_BYTES){await reader.cancel();throw new WorkbenchError(502,'搜索响应超过2MB限制。','search_response_too_large');}chunks.push(value);}}
  finally{reader.releaseLock();}
  try{return JSON.parse(Buffer.concat(chunks,size).toString('utf8'));}catch{throw new WorkbenchError(502,'搜索服务返回了无法解析的 JSON。','search_invalid_response');}
}
function normalize(payload:unknown,provider:string,secrets:string[]):WebSearchResult[]{
  const data=payload&&typeof payload==='object'?payload as Record<string,any>:null;
  const rows=provider==='brave'?data?.web?.results:data?.results;
  if(!Array.isArray(rows))throw new WorkbenchError(502,'搜索服务响应缺少 results 列表，请检查 provider 与接口地址。','search_invalid_response');
  const redact=redactor(secrets),seen=new Set<string>(),results:WebSearchResult[]=[];
  for(const value of rows.slice(0,100)){
    if(!value||typeof value!=='object')continue;
    const title=text(value.title).trim(),rawURL=text(value.url).trim();if(!title||!rawURL||rawURL.length>4000)continue;
    let url:URL;try{url=new URL(rawURL);}catch{continue;}
    let decodedURL=rawURL;try{decodedURL=decodeURIComponent(rawURL);}catch{}
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||redact(rawURL)!==rawURL||redact(decodedURL)!==decodedURL)continue;
    url.hash='';if(seen.has(url.href))continue;seen.add(url.href);
    const summary=text(value.summary)||text(value.snippet)||text(value.description)||text(value.content);
    const rawDate=text(value.publishedAt)||text(value.published_date)||text(value.page_age);
    const publishedAt=/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(rawDate)&&Number.isFinite(Date.parse(rawDate))?rawDate:undefined;
    results.push({title:redact(title.replace(/<[^>]*>/g,'')).slice(0,600),url:url.href,summary:redact(summary.replace(/<[^>]*>/g,'')).slice(0,6000),...(publishedAt?{publishedAt}:{})});
    if(results.length>=20)break;
  }
  return results;
}

/** Only the selected, Owner-configured service receives the query. No project context is forwarded. */
export async function searchWeb(actor:Actor,input:{query?:unknown;serviceId?:unknown}):Promise<WebSearchResponse>{
  assertScope(actor,'search:read');
  const query=typeof input.query==='string'?input.query.trim():'';
  if(!query||query.length>1000||Buffer.byteLength(query)>4000)throw new WorkbenchError(400,'请输入1至1000字的搜索词。','search_query_invalid');
  let service:WBRecord|undefined;
  if(input.serviceId!==undefined){
    if(typeof input.serviceId!=='string'||!input.serviceId)throw new WorkbenchError(400,'搜索服务标识无效。','search_service_invalid');
    service=await getRecord('search',input.serviceId,actor);
    if(service.data.enabled===false)throw new WorkbenchError(409,'所选搜索服务已停用。','search_service_disabled');
  }else{
    const enabled=(await listRecords('search',actor)).filter(row=>row.data.enabled!==false);service=enabled.find(row=>row.data.default===true)||enabled[0];
  }
  if(!service)throw new WorkbenchError(409,'请先在设置中添加并启用搜索服务。','search_not_configured');
  const provider=text(service.data.provider)||'custom';if(!providers.has(provider))throw new WorkbenchError(400,'此搜索 provider 暂不支持，请检查服务配置。','search_provider_unsupported');
  const url=endpoint(service,provider),secrets=await getRecordSecrets('search',service.id),apiKey=secrets.apiKey||'';
  if(['tavily','brave'].includes(provider)&&!apiKey)throw new WorkbenchError(409,'所选搜索服务需要先配置 API 密钥。','search_key_required');
  const headers:Record<string,string>={Accept:'application/json','User-Agent':'ReaderWorkbench/1.0 Search'};
  const init:RequestInit={method:provider==='tavily'?'POST':'GET',headers,redirect:'error',cache:'no-store'};
  if(provider==='tavily'){
    headers.Authorization='Bearer '+apiKey;headers['Content-Type']='application/json';
    init.body=JSON.stringify({query,search_depth:'basic',max_results:10,include_answer:false,include_raw_content:false,include_images:false,include_published_date:true});
  }else{
    url.searchParams.set('q',query);
    if(provider==='brave'){headers['X-Subscription-Token']=apiKey;url.searchParams.set('count','20');}
    else{if(apiKey)headers.Authorization='Bearer '+apiKey;if(provider==='searxng')url.searchParams.set('format','json');}
  }
  const configuredTimeout=Number(service.data.timeoutMs||15000),timeout=Math.min(30000,Math.max(250,Number.isFinite(configuredTimeout)?configuredTimeout:15000));
  return withExecutionBudget(actor,'collection',service.id,0,async()=>{
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeout);init.signal=controller.signal;
  try{
    const response=await fetch(url,init);
    if(!response.ok){await response.body?.cancel();throw new WorkbenchError(502,'搜索服务返回 HTTP '+response.status+'，请核对接口和凭证。','search_upstream_error');}
    const payload=await responseJSON(response);
    return {value:{results:normalize(payload,provider,Object.values(secrets)),serviceId:service.id}};
  }catch(error){
    if(error instanceof WorkbenchError)throw error;
    throw new WorkbenchError(controller.signal.aborted?504:502,controller.signal.aborted?'搜索超过总时限，请稍后重试。':'搜索连接失败或重定向被拒绝，请检查所选服务。',controller.signal.aborted?'search_timeout':'search_connection_failed');
  }finally{clearTimeout(timer);}
  });
}
