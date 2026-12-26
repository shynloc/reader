import {createHash} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {SSEClientTransport} from '@modelcontextprotocol/sdk/client/sse.js';
import {z} from 'zod';
import {query} from '../db';
import {assertScope} from './auth';
import {getRecord,getRecordSecrets,createRecord} from './records';
import {decryptSecrets,encryptSecrets} from './secrets';
import {WorkbenchError} from './errors';
import {metricImportPlatform} from './metric-import-account';
import {isCalendarTimezone} from './calendar-dates';
import {withExecutionBudget} from './execution-runner';
import {normalizeXProfileMetrics,type PlatformMetricCandidate,type PlatformMetricPreview} from './platform-metrics-shared';
import type {Actor,WBRecord,RecordData} from './types';

const id=z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/),MAX_BYTES=1_000_000,PREVIEW_TTL=15*60_000;
export const platformMetricPreviewSchema=z.object({accountId:id}).strict();
export const platformMetricConfirmSchema=z.object({previewToken:z.string().min(40).max(30000),confirmed:z.literal(true)}).strict();
const text=(value:unknown)=>typeof value==='string'?value:'';
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function readPermission(actor:Actor){assertScope(actor,'accounts:read');assertScope(actor,'metrics:read');}
async function linkedAccount(actor:Actor,accountId:string){
  const account=await getRecord('accounts',accountId,actor);
  if(account.data.enabled===false)throw new WorkbenchError(409,'所选账号已停用。','platform_metric_account_disabled');
  if(metricImportPlatform(text(account.data.platform))!=='x')throw new WorkbenchError(409,'此平台尚未接入可核验的只读指标接口，请继续使用实际报表、截图或手工录入。','platform_metrics_unsupported');
  if(!text(account.data.handle||account.data.username).trim()&&!text(account.data.externalId).trim())throw new WorkbenchError(409,'请先为所选账号填写真实 X handle 或平台用户 ID。','platform_metric_identity_missing');
  if(!isCalendarTimezone(account.data.timezone))throw new WorkbenchError(409,'请先为所选账号配置有效的平台时区。','platform_metric_timezone_missing');
  const connectorId=text(account.data.connectorId);if(!connectorId)throw new WorkbenchError(409,'所选账号尚未绑定网站自己的 X MCP 连接器；聊天中的连接不会自动接入网站。','platform_metric_connector_missing');
  // Business read authority covers only this Owner-configured account link, not arbitrary connector records.
  const connector=await getRecord('connectors',connectorId,{...actor,scopes:[...actor.scopes,'connectors:read']});
  if(connector.data.enabled===false)throw new WorkbenchError(409,'所选账号的连接器已停用。','platform_metric_connector_disabled');
  if(metricImportPlatform(text(connector.data.platform))!=='x')throw new WorkbenchError(409,'所选账号绑定的连接器未声明为 X 平台，未执行资料查询。','platform_metric_connector_platform_mismatch');
  if(connector.data.transport!=='mcp')throw new WorkbenchError(409,'账号资料读取目前只支持已配置的 X MCP；其他协议没有可核验的指标契约。','platform_metrics_unsupported');
  return {account,connector};
}
function unwrap(input:any,depth=0):unknown{
  if(depth>5)throw new WorkbenchError(502,'平台资料包装层次异常。','platform_metric_response_invalid');
  if(input?.isError||input?.error||input?.success===false)throw new WorkbenchError(502,'X 资料工具拒绝请求，请核对网站连接器的授权与额度。','platform_metric_upstream_error');
  if(input?.structuredContent)return unwrap(input.structuredContent,depth+1);
  if(Array.isArray(input?.content)){const blocks=input.content.filter((block:any)=>block.type==='text'&&typeof block.text==='string');if(blocks.length!==1)throw new WorkbenchError(502,'平台工具未返回唯一的资料文本。','platform_metric_response_invalid');let parsed;try{parsed=JSON.parse(blocks[0].text);}catch{return blocks[0].text;}return unwrap(parsed,depth+1);}
  if(input?.result&&(typeof input.result==='object'||typeof input.result==='string'))return unwrap(input.result,depth+1);
  return input;
}
/** The same official SDK/protocol choices as publishing, with a fixed read tool and a bounded, same-origin fetch. */
async function readXProfile(connector:WBRecord,secrets:Record<string,string>):Promise<unknown>{
  let endpoint:URL;try{endpoint=new URL(text(connector.data.baseUrl));}catch{throw new WorkbenchError(400,'网站连接器地址无效。','platform_metric_endpoint_invalid');}
  if(!['http:','https:'].includes(endpoint.protocol)||endpoint.username||endpoint.password||[...endpoint.searchParams.keys()].some(key=>/^(key|api[_-]?key|access[_-]?token|token|secret|password)$/i.test(key)))throw new WorkbenchError(400,'网站连接器地址不能携带凭据。','platform_metric_endpoint_invalid');
  const timeout=Math.min(30000,Math.max(250,Number(connector.data.timeoutMs)||15000)),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeout),client=new Client({name:'reader-platform-metrics',version:'1.0.0'});
  const boundedFetch:typeof fetch=async(input,init)=>{
    const url=new URL(input instanceof Request?input.url:String(input));if(url.origin!==endpoint.origin)throw new Error('cross_origin_transport');
    const response=await fetch(input,{...init,redirect:'error',credentials:'omit',signal:AbortSignal.any([controller.signal,...(init?.signal?[init.signal]:[])])});
    if(Number(response.headers.get('content-length')||0)>MAX_BYTES){await response.body?.cancel();throw new Error('response_limit');}
    if(!response.body)return response;
    const reader=response.body.getReader();let size=0;
    const body=new ReadableStream<Uint8Array>({async pull(stream){try{const part=await reader.read();if(part.done){reader.releaseLock();stream.close();return;}size+=part.value.byteLength;if(size>MAX_BYTES){await reader.cancel();stream.error(new Error('response_limit'));return;}stream.enqueue(part.value);}catch(error){stream.error(error);}},async cancel(reason){await reader.cancel(reason);}});
    return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
  };
  const headers:Record<string,string>={};if(secrets.apiKey)headers.Authorization='Bearer '+secrets.apiKey;
  const options={requestInit:{headers,redirect:'error' as const},fetch:boundedFetch},sse=connector.data.protocol==='sse'||(!connector.data.protocol&&/\/sse\/?$/.test(endpoint.pathname));
  const transport=sse?new SSEClientTransport(endpoint,options):new StreamableHTTPClientTransport(endpoint,options);
  try{
    await client.connect(transport,{timeout});const tools:any[]=[],cursors=new Set<string>();let cursor:string|undefined;
    do{const page=await client.listTools(cursor?{cursor}:undefined,{timeout});tools.push(...page.tools);cursor=page.nextCursor;if(tools.length>200||cursor&&cursors.has(cursor))throw new WorkbenchError(502,'连接器工具发现超过有界范围。','platform_metric_discovery_limit');if(cursor)cursors.add(cursor);}while(cursor);
    const candidates=tools.filter(tool=>tool.name==='get_me');if(candidates.length!==1)throw new WorkbenchError(409,'连接器未提供唯一的只读 get_me 工具，未执行平台调用。','platform_metric_tool_missing');
    const tool=candidates[0];if(tool.annotations?.destructiveHint===true||tool.annotations?.readOnlyHint===false||(tool.inputSchema?.required||[]).length)throw new WorkbenchError(409,'连接器的 get_me 声明与固定只读空参数契约不符，未执行调用。','platform_metric_tool_invalid');
    return unwrap(await client.callTool({name:'get_me',arguments:{}},undefined,{timeout}));
  }catch(error){if(error instanceof WorkbenchError)throw error;throw new WorkbenchError(controller.signal.aborted?504:502,controller.signal.aborted?'读取 X 资料超过总时限，请稍后重试。':'网站 X MCP 连接、授权或有界资料读取失败，请检查服务设置。',controller.signal.aborted?'platform_metric_timeout':'platform_metric_connection_failed');}
  finally{clearTimeout(timer);controller.abort();try{await client.close();}catch{}}
}
type Observation={version:1;actorId:string;actorType:Actor['type'];expiresAt:string;accountRevision:number;connectorId:string;connectorRevision:number;candidate:PlatformMetricCandidate};
export async function previewPlatformMetrics(actor:Actor,input:unknown):Promise<PlatformMetricPreview>{
  readPermission(actor);const parsed=platformMetricPreviewSchema.safeParse(input);if(!parsed.success)throw new WorkbenchError(400,'读取指标只接受明确的账号 ID，不接受工具名、地址或任意平台参数。','platform_metric_input_invalid');
  const {account,connector}=await linkedAccount(actor,parsed.data.accountId),secrets=await getRecordSecrets('connectors',connector.id);
  const candidate=await withExecutionBudget(actor,'collection',connector.id,0,async()=>{const raw=await readXProfile(connector,secrets);try{return {value:normalizeXProfileMetrics(raw,account,new Date().toISOString())};}catch(error){throw new WorkbenchError(409,(error as Error).message,'platform_metric_identity_or_data_invalid');}});
  const expiresAt=new Date(Date.now()+PREVIEW_TTL).toISOString(),observation:Observation={version:1,actorId:actor.id,actorType:actor.type,expiresAt,accountRevision:account.revision,connectorId:connector.id,connectorRevision:connector.revision,candidate};
  return {candidate,previewToken:encryptSecrets({purpose:'reader-platform-metrics-v1',observation:JSON.stringify(observation)}),expiresAt,message:'只读资料已取得，尚未写入指标。核对所选账号、观测日期和读数后再确认。'};
}
function observationFromToken(actor:Actor,previewToken:string):Observation{
  try{const decoded=decryptSecrets(previewToken);if(decoded.purpose!=='reader-platform-metrics-v1')throw 0;const observation=JSON.parse(decoded.observation) as Observation;
    if(observation.version!==1||observation.actorId!==actor.id||observation.actorType!==actor.type||!id.safeParse(observation.candidate?.accountId).success||!id.safeParse(observation.connectorId).success||!Number.isInteger(observation.accountRevision)||!Number.isInteger(observation.connectorRevision)||!Number.isFinite(Date.parse(observation.expiresAt)))throw 0;return observation;
  }catch(error){if(error instanceof WorkbenchError&&error.code==='encryption_not_configured')throw error;throw new WorkbenchError(400,'读取预览凭证无效，或不属于当前使用者；请重新读取。','platform_metric_preview_invalid');}
}
export async function confirmPlatformMetrics(actor:Actor,input:unknown){
  readPermission(actor);assertScope(actor,'metrics:write');const parsed=platformMetricConfirmSchema.safeParse(input);if(!parsed.success)throw new WorkbenchError(400,'请提供读取预览凭证并明确确认入库。','platform_metric_confirmation_required');
  const observation=observationFromToken(actor,parsed.data.previewToken),fingerprint=hash(observation),key='platform-metric:'+fingerprint;
  // Return only this actor's own receipt; this does not expose another actor's metrics or connector configuration.
  const cached=(await query<{result:WBRecord}>('SELECT result FROM wb_idempotency WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,'records.create:metrics',key])).rows[0]?.result;
  if(cached)return {item:cached,reused:true,message:'已复用本次观测的入库回执，没有重复创建；后续更正请查看当前修订。'};
  if(Date.parse(observation.expiresAt)<Date.now())throw new WorkbenchError(409,'读取预览已超过15分钟，请重新读取并核对当前资料。','platform_metric_preview_expired');
  const {account,connector}=await linkedAccount(actor,observation.candidate.accountId);
  if(account.revision!==observation.accountRevision||connector.id!==observation.connectorId||connector.revision!==observation.connectorRevision)throw new WorkbenchError(409,'账号身份或连接配置已更新，请重新读取与核对；旧快照未改动。','revision_conflict');
  const {candidate}=observation,data:RecordData={...candidate,origin:'platform-read',precisionNote:'仅保存接口实际返回的非负整数。缺失项保持缺失；观测日期不是历史报表窗口。',rawSource:{type:'x-mcp-get-me',tool:'get_me',connectorId:connector.id,connectorRevision:connector.revision,accountRevision:account.revision,identity:candidate.identity,observedAt:candidate.observedAt,timeBasis:'server-observation-in-account-timezone',fingerprint,fields:Object.keys(candidate.values).map(key=>({followers:'public_metrics.followers_count',following:'public_metrics.following_count',posts:'public_metrics.tweet_count'}[key]))}};
  const item=await createRecord('metrics',data,actor,{idempotencyKey:key,expectedReferences:[{id:account.id,kind:'accounts',revision:account.revision},{id:connector.id,kind:'connectors',revision:connector.revision}]});
  return {item,reused:false,message:'已保存独立的平台观测快照；数字输入暂标未核实，可在更正界面逐项核对。旧指标和历史修订保持原样。'};
}
export async function platformMetricsAction(actor:Actor,input:unknown){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new WorkbenchError(400,'平台指标操作无效。','platform_metric_input_invalid');const {action,...data}=input as Record<string,unknown>;
  if(action==='preview')return previewPlatformMetrics(actor,data);if(action==='confirm')return confirmPlatformMetrics(actor,data);throw new WorkbenchError(400,'请选择读取预览或确认入库。','platform_metric_input_invalid');
}
