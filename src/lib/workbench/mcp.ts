import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {assertScope,assertWriteOrigin,requireActor} from './auth';
import {WorkbenchError} from './errors';
import {createRecord,getRecord,listRecords,updateRecord} from './records';
import {collectArticleRecord} from './collect-article-record';
import {preparePublication,getPublicationTask,publicationAction} from './publishing';
import {searchWeb} from './search';
import {modelCompletion,syncRSS} from './actions';
import {correctMetric} from './metric-correction';
import {normalizeMetricInputDeclarations} from './metric-input-proof';
import {parseMetricJSONLossless} from './metric-import-numbers';
import {deriveAnalysisAction,analysisActionSchema} from './analysis-actions';
import {analysisActionTargets} from './analysis-actions-shared';
import {previewPlatformMetrics,confirmPlatformMetrics,platformMetricPreviewSchema,platformMetricConfirmSchema} from './platform-metrics';
import type {Actor,RecordData,RecordKind} from './types';
import {runLocalFreezeOperation,isLocalFreezeUnavailable} from './freeze-integration';
import {startTopicProject,startTopicProjectSchema} from './topic-project';
import {startArticleTopic,articleTopicSchema} from './article-topic';

const id=z.string().min(1).max(128);
const revision=z.number().int().min(1);
const data=z.record(z.string(),z.unknown());
const key=z.string().min(8).max(200);
const listInput={limit:z.number().int().min(1).max(2000).optional(),offset:z.number().int().min(0).optional(),query:z.string().max(200).optional()};
const allowed=(actor:Actor,scope:string)=>actor.type==='owner'||actor.scopes.includes(scope)||actor.scopes.includes('*');
const result=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value)}],structuredContent:value as Record<string,unknown>});
function toolError(error:unknown){
  if(isLocalFreezeUnavailable(error))return {...result({error:'工作台正在维护，暂不接受新操作。',code:'workspace_frozen',status:503}),isError:true};
  const known=error instanceof WorkbenchError;
  const value={error:known?error.message:'工作台操作失败，请重试或检查服务状态。',code:known?error.code:'internal_error',...(known?{status:error.status,details:error.details}:{})};
  return {...result(value),isError:true};
}

export type WorkbenchMcpToolRunner=<T>(kind:'mcp-tool',operation:()=>T|Promise<T>)=>Promise<T>;
/** The SDK may detach a callback from its HTTP/transport lifetime. Track the actual
 * business promise, including its finally/cleanup, rather than transport.close(). */
export function trackWorkbenchMcpTool<Args extends unknown[]>(callback:(...args:Args)=>CallToolResult|Promise<CallToolResult>,run:WorkbenchMcpToolRunner=runLocalFreezeOperation){
  return async(...args:Args):Promise<CallToolResult>=>{
    try{return await run('mcp-tool',()=>callback(...args));}catch(error){return toolError(error);}
  };
}

/** Builds a request-scoped MCP server; the actor always comes from the HTTP credential. */
export function createWorkbenchMcpServer(actor:Actor,options:{runOperation?:WorkbenchMcpToolRunner}={}){
  assertScope(actor,'mcp:use');
  const server=new McpServer({name:'reader-workbench',version:'0.1.0'},{
    instructions:'Reader 自媒体工作台。先读取记录，再按当前 revision 更新；创建操作使用稳定 idempotencyKey。网页与本服务共享数据、校验和权限。资讯及指标保留原始来源和业务日期；草稿不代表平台已发布。发布须独立 publish 权限，Agent 正式发布还须账号所有者允许；未知结果先核验，不能盲目重试。工具从不返回平台或模型密钥。',
    maxToolInputElements:15000,
  });
  // This capability is supplied only by trusted server code, never HTTP/tool input.
  const registerTool:typeof server.registerTool=(name,config,callback)=>server.registerTool(name,config,
    trackWorkbenchMcpTool(callback as (...args:unknown[])=>CallToolResult|Promise<CallToolResult>,options.runOperation||runLocalFreezeOperation) as typeof callback);
  const list=(name:string,kind:RecordKind,description:string)=>{
    if(!allowed(actor,`${kind}:read`))return;
    registerTool(name,{description,inputSchema:listInput,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}},async args=>{
      try{const items=await listRecords(kind,actor,{limit:args.limit??50,offset:args.offset??0,q:args.query});return result({items,nextOffset:items.length===(args.limit??50)?(args.offset??0)+items.length:null});}catch(error){return toolError(error);}
    });
  };
  const get=(name:string,kind:RecordKind,description:string)=>{
    if(!allowed(actor,`${kind}:read`))return;
    registerTool(name,{description,inputSchema:{id},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}},async args=>{
      try{return result({item:await getRecord(kind,args.id,actor)});}catch(error){return toolError(error);}
    });
  };
  const create=(name:string,kind:RecordKind,description:string)=>{
    if(!allowed(actor,`${kind}:write`))return;
    registerTool(name,{description,inputSchema:{data,idempotencyKey:key,...(kind==='metrics'?{numericInputs:z.record(z.string(),z.string()).optional(),expectedAccountRevision:revision.optional()}:{})},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}},async args=>{
      try{if(kind==='articles')return result(await collectArticleRecord(actor,args.data as RecordData,{idempotencyKey:args.idempotencyKey}));const declared=kind==='metrics'?normalizeMetricInputDeclarations(args.data as RecordData,(args as RecordData).numericInputs):{data:args.data as RecordData,inputs:{}};return result({item:await createRecord(kind,declared.data,actor,{idempotencyKey:args.idempotencyKey,...(Object.keys(declared.inputs).length?{metricInputValues:declared.inputs,metricProofAccountRevision:(args as RecordData).expectedAccountRevision as number}:{})})});}catch(error){return toolError(error);}
    });
  };
  const update=(name:string,kind:RecordKind,description:string)=>{
    if(!allowed(actor,`${kind}:write`))return;
    registerTool(name,{description,inputSchema:{id,revision,data},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false}},async args=>{
      try{return result({item:await updateRecord(kind,args.id,args.data as RecordData,args.revision,actor)});}catch(error){return toolError(error);}
    });
  };
  list('list_articles','articles','列出阅读素材，保留来源、原文链接、业务日期、阅读标记。可分页。');
  list('search_articles','articles','通过 query 搜索资讯标题、正文或来源；使用相同阅读资料库。');
  get('get_article','articles','读取一个完整阅读素材。');
  create('create_article','articles','收录资讯或 Agent 采集素材。data.title 必填；有原文链接时跨来源去重，保留既有正文和标记。保留真实来源链接、publishedAt、collectedAt 和作者，未知值不补造。稳定 idempotencyKey 保留原请求回执；重复时返回 duplicate，有 articles:read 才返回既有正文，否则仅 referenceOnly 引用。');
  update('update_article','articles','按当前 revision 修订素材或阅读标记；保留来源和业务日期，不因本次更新改写事件时间。');
  list('list_sources','sources','列出已配置的 RSS / Atom 来源、启停、同步间隔、最近成功与错误。读取来源不触发抓取。');
  get('get_source','sources','读取来源配置和真实同步状态；不返回凭据，不触发网络请求。');
  list('list_topics','topics','列出创作选题，包括材料关联、角度、优先级和状态。');
  get('get_topic','topics','读取一个选题及当前修订号。');
  create('create_topic','topics','创建选题。data.title 必填；articleIds 引用阅读素材；提供稳定幂等键以防重复创建。');
  update('update_topic','topics','按当前 revision 更新选题。不会覆盖其他客户端已保存的更新。');
  if(['articles:read','topics:read','topics:write'].every(scope=>allowed(actor,scope)))registerTool('start_article_topic',{
    description:'按指定素材修订从服务器创建或复用关联选题；新选题保留有界来源摘录和原素材修订，截断及不支持字段列于 sourceSnapshot，不修改素材。已有选题沿用其原资料，多个关联选题时拒绝自动选择。网页和此工具按素材串行；通用 create_topic 可为同一素材另建不同角度，不参与此去重协议。不会调用模型或发布。',
    inputSchema:articleTopicSchema.shape,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async args=>{try{return result(await startArticleTopic(actor,args));}catch(error){return toolError(error);}});
  list('list_projects','projects','列出创作项目。');
  get('get_project','projects','读取创作项目的上下文、正文和对话等已保存数据。');
  create('create_project','projects','创建创作项目。data.title 必填，可用 topicId 关联既有选题。');
  update('update_project','projects','保存创作项目正文或上下文；必须提供当前 revision。');
  if(['topics:read','articles:read','projects:read','projects:write'].every(scope=>allowed(actor,scope)))registerTool('start_topic_project',{
    description:'按指定选题修订从服务器读取关联素材，建立或返回已有创作项目。新建时保存来源修订与有界资料包；返回已有项目时沿用旧资料包，不代表当前来源一致。新建时缺失素材或来源并发变化会拒绝；已有项目可在素材移除后继续打开。不会调用模型或发布。可显式传 markCreating=true，需 topics:write：只对新建项目尝试按 revision 更新选题状态，结果在 topicStatus 返回；已有项目、已完成和暂存选题不会重置。网页和此工具的该操作按选题串行，但通用 create_project 可单独创建项目，不能保证外部通用写入不重复。',
    inputSchema:startTopicProjectSchema.shape,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async args=>{try{return result(await startTopicProject(actor,args));}catch(error){return toolError(error);}});
  list('list_wechat_presets','formatPresets','列出已保存的公众号排版预设，包括名称、主题、字体和间距；不修改稿件。需要 formatPresets:read。');
  get('get_wechat_preset','formatPresets','读取一个公众号排版预设及修订号。应用到稿件时应复制主题和排版参数，不保留实时引用。需要 formatPresets:read。');
  create('create_wechat_preset','formatPresets','创建公众号排版预设；data 仅支持 name、platform=wechat、theme 和 typography，服务端校验全部排版参数。使用稳定 idempotencyKey；不会修改稿件或已冻结发布任务。需要 formatPresets:write。');
  update('update_wechat_preset','formatPresets','按当前 revision 更新公众号排版预设；修改预设不会改变已有稿件或发布任务。需要 formatPresets:write。');
  list('list_variants','variants','列出各平台稿件。');
  get('get_variant','variants','读取平台稿件与其修订号；稿件状态不等同于发布结果。');
  create('create_variant','variants','创建平台稿件。data.projectId、platform 必填，可关联 accountId；只保存工作台稿件，不调用平台发布。');
  update('update_variant','variants','按当前 revision 更新平台稿件，不执行平台发布。');
  list('list_metrics','metrics','读取账号指标快照，保留来源日期与平台口径，不补造缺失值。');
  get('get_metric','metrics','读取一份指标快照及当前修订，保留原始业务日期、来源、统计口径与显示精度。');
  create('create_metric','metrics','写入真实指标快照。data.accountId 必须指向已登记账号；保留 asOf、source、values、scope 和 precisionNote 等来源字段，未知值不写为零。使用稳定 idempotencyKey 防止重复导入。');
  if(['accounts:read','metrics:read'].every(scope=>allowed(actor,scope)))registerTool('read_platform_metrics',{
    description:'通过网站中所选账号绑定的X MCP固定只读get_me读取账号资料计数，验证handle/平台ID后返回候选和15分钟预览凭证；不会写入指标、不提供任意工具或URL调用。其他平台明确未支持。',
    inputSchema:platformMetricPreviewSchema.shape,annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true},
  },async args=>{try{return result(await previewPlatformMetrics(actor,args));}catch(error){return toolError(error);}});
  if(['accounts:read','metrics:read','metrics:write'].every(scope=>allowed(actor,scope)))registerTool('confirm_platform_metrics',{
    description:'明确确认先前read_platform_metrics的候选凭证，保存独立指标快照；绑定当前actor与账号/连接器修订，重复确认复用回执，不覆盖旧指标。不调用平台写入。',
    inputSchema:platformMetricConfirmSchema.shape,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async args=>{try{return result(await confirmPlatformMetrics(actor,args));}catch(error){return toolError(error);}});
  update('update_metric','metrics','按当前 revision 更正指标快照或来源说明，保留统计口径与原始精度；不会覆盖其他客户端已更新的数据。');
  if(['metrics:read','metrics:write'].every(scope=>allowed(actor,scope)))registerTool('correct_metric',{
    description:'更正已保存指标，在同一ID上保存新修订及必填更正理由。逐项 numericInputs 是当前主体声明的数字原文，对应 data.values 必须是完全相同的字符串；只核验输入无损，不认证平台事实。未声明数字保持未核实。先读取当前 revision，冲突时重新核对。',
    inputSchema:{id,revision,data,reason:z.string().min(1).max(2000),restoredFromRevision:revision.optional(),numericInputs:z.record(z.string(),z.string()).optional(),expectedAccountRevision:revision.optional(),preserveValues:z.array(z.string()).max(200).optional(),idempotencyKey:key.optional()},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false}
  },async args=>{try{return result(await correctMetric(actor,args));}catch(error){return toolError(error);}});
  list('list_accounts','accounts','列出登记账号、平台身份、时区、连接器关联和所有者设置的 Agent 发布政策；不返回凭据。配置声明不等同于实际平台授权。');
  get('get_account','accounts','读取指定账号的运营配置、平台身份与 Agent 发布策略；不返回连接器凭据。');
  list('list_analyses','analyses','读取已保存的运营分析及指标/来源关联，不用导入日期替代业务日期。');
  get('get_analysis','analyses','读取分析内容、依据和当前修订。');
  create('create_analysis','analyses','保存基于真实资料的分析，建议包含 title、accountId、metricIds、body 和来源日期；可用 metricEvidence={version:1,basis:"analysis-input",metrics:[{id,revision,data}]} 保留当时输入。没有保存的历史版本不会自动补造。使用稳定 idempotencyKey。');
  update('update_analysis','analyses','按当前 revision 更正分析或依据关联，保留原始指标与业务日期。');
  const actionKinds={topic:'topics',project:'projects',task:'tasks'} as const;
  const targets=analysisActionTargets.filter(target=>allowed(actor,actionKinds[target]+':write'));
  if(allowed(actor,'analyses:read')&&allowed(actor,'metrics:read')&&targets.length)registerTool('derive_analysis',{
    description:'依据指定分析revision明确创建新选题、全新续篇创作项目或普通账号运营待办。保留analysisId/revision、原指标精确来源/口径/精度快照和理由；无metricIds的历史分析明确标为未逐条关联，不借用今天的新数据。不覆盖旧稿、不创建publish任务、不猜排期。需analyses:read、metrics:read及对应目标write，使用稳定幂等键。',
    inputSchema:{...analysisActionSchema.shape,target:z.enum(targets as [typeof targets[number],...typeof targets[number][]])},annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async args=>{try{return result(await deriveAnalysisAction(actor,args));}catch(error){return toolError(error);}});
  if(allowed(actor,'search:read'))registerTool('search_web',{
    description:'通过所有者已配置的搜索服务检索网页，只向所选服务发送 query，不发送项目正文或凭据。结果可用 create_article 收录。',
    inputSchema:{query:z.string().min(1).max(1000),serviceId:id.optional()},
    annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true},
  },async args=>{try{return result(await searchWeb(actor,args));}catch(error){return toolError(error);}});
  if(['sources:read','sources:write','articles:write'].every(scope=>allowed(actor,scope)))registerTool('sync_source',{
    description:'立即同步一个启用的 RSS / Atom 来源，使用网页同一采集、内网防护、去重与错误记录服务；暂停来源不会抓取。',
    inputSchema:{sourceId:id},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true},
  },async args=>{try{return result(await syncRSS(actor,args.sourceId));}catch(error){return toolError(error);}});
  if(['models:read','projects:write'].every(scope=>allowed(actor,scope)))registerTool('assist_project',{
    description:'调用已配置模型辅助指定创作项目，使用保存资料与当前稿件；读取项目还需 projects:read。只接收 user/assistant 对话，可传最新 currentDraft，返回提案但不自动覆盖正文，采纳时用 update_project/update_variant。',
    inputSchema:{projectId:id,modelId:id.optional(),accountId:id.optional(),messages:z.array(z.object({role:z.enum(['user','assistant']),content:z.string().min(1).max(100000)})).min(1).max(30),context:data.optional(),instruction:z.string().max(40000).optional()},
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true},
  },async args=>{try{return result(await modelCompletion(actor,args));}catch(error){return toolError(error);}});
  if(allowed(actor,'publish:draft')||allowed(actor,'publish:execute'))registerTool('prepare_publication',{
    description:'按已保存稿件的 revision 和目标账号预检并冻结任务。draft/manual/update-draft 需 publish:draft；publish/schedule 需 publish:execute 且账号已允许 Agent 公开发布。继续已有原生草稿必须传 fromDraftTaskId+publish；只有 WordPress 支持 fromDraftTaskId+update-draft，保留原 ID 并生成新快照任务。内容变化不可直接发布旧草稿；未知结果不得重发。普通立即动作会真实调用连接器，schedule 保存到期任务。还需 variants/accounts/connectors:read。',
    inputSchema:{variantId:id,accountId:id,revision,action:z.enum(['draft','publish','schedule','manual','update-draft']),fromDraftTaskId:id.optional(),scheduledAt:z.string().max(100).optional()},
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:true},
  },async args=>{try{return result(await preparePublication(actor,args));}catch(error){return toolError(error);}});
  if(allowed(actor,'publish:read'))registerTool('get_publication',{
    description:'读取一个真实发布任务及冻结版本、阶段、远端标识和结果；只读，不触发重发。需 publish:read。',
    inputSchema:{id},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},
  },async args=>{try{return result({item:await getPublicationTask(actor,args.id)});}catch(error){return toolError(error);}});
  if(['publish:read','publish:draft','publish:execute'].some(scope=>allowed(actor,scope)))registerTool('publication_action',{
    description:'对已有发布任务进行 get/check-result/cancel/retry；读取与平台核验需 publish:read；取消/重试还需原动作发布权限，Agent 只能操作本人发起任务。未知/部分远端结果禁止盲目重试。人工结果回填仅供所有者。',
    inputSchema:{taskId:id,revision:revision.optional(),action:actor.type==='owner'?z.enum(['get','check-result','cancel','retry','manual-result']):z.enum(['get','check-result','cancel','retry']),...(actor.type==='owner'?{resultUrl:z.string().url().max(4000).optional(),businessDate:z.string().max(10).optional(),publishedAt:z.string().max(100).optional()}:{} )},
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true},
  },async args=>{try{return result(await publicationAction(actor,args));}catch(error){return toolError(error);}});
  list('list_tasks','tasks','列出执行任务、状态、最近结果和调度信息。');
  if(allowed(actor,'tasks:write'))registerTool('report_task',{
    description:'上报真实执行任务。新任务需 data.title 与 idempotencyKey；更新既有任务需 id 与 revision。仅报告执行事实，不宣称未核验的发布成功。需要 tasks:write。',
    inputSchema:{id:id.optional(),revision:revision.optional(),data,idempotencyKey:key.optional()},
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false},
  },async args=>{
    try{
      const details={...args.data,reportedBy:actor.id,reportedByName:actor.name};
      if(args.id){if(!args.revision)throw new WorkbenchError(400,'更新任务需要当前修订号。','revision_required');return result({item:await updateRecord('tasks',args.id,details,args.revision,actor)});}
      if(!args.idempotencyKey)throw new WorkbenchError(400,'创建任务需要稳定的幂等键。','idempotency_key_required');
      return result({item:await createRecord('tasks',details,actor,{idempotencyKey:args.idempotencyKey})});
    }catch(error){return toolError(error);}
  });
  return server;
}

function rpcError(error:unknown){
  if(isLocalFreezeUnavailable(error))return Response.json({jsonrpc:'2.0',id:null,error:{code:-32603,message:'工作台正在维护，暂不接受新操作。',data:{code:'workspace_frozen'}}},{status:503,headers:{'Cache-Control':'no-store'}});
  const known=error instanceof WorkbenchError,status=known?error.status:500;
  return Response.json({jsonrpc:'2.0',id:null,error:{code:status===401?-32001:status===403?-32003:-32603,message:known?error.message:'工作台 MCP 请求失败。',data:{code:known?error.code:'internal_error'}}},{status,headers:{'Cache-Control':'no-store',...(status===401?{'WWW-Authenticate':'Bearer realm="reader-workbench"'}:{})}});
}
async function checkMetricMcpJson(req:Request){
  const reader=req.clone().body?.getReader(),chunks:Uint8Array[]=[];let size=0;
  if(reader){try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>2_000_000){await reader.cancel();throw new WorkbenchError(413,'请求内容过大。','body_too_large');}chunks.push(value);}}finally{reader.releaseLock();}}
  const raw=Buffer.concat(chunks).toString('utf8');let parsed:unknown;try{parsed=JSON.parse(raw);}catch{return;}
  const batch=Array.isArray(parsed),calls:unknown[]=Array.isArray(parsed)?parsed:[parsed],metricIndexes=new Set<number>();
  calls.forEach((call,index)=>{if(call&&typeof call==='object'&&!Array.isArray(call)&&(call as RecordData).method==='tools/call'){const params=(call as RecordData).params;if(params&&typeof params==='object'&&!Array.isArray(params)&&['create_metric','correct_metric','update_metric'].includes(String((params as RecordData).name)))metricIndexes.add(index);}});
  if(metricIndexes.size){
    let unsafe;try{unsafe=parseMetricJSONLossless(raw).preservedNumbers;}catch{throw new WorkbenchError(400,'指标请求包含重复字段或无法安全解析。','invalid_json');}
    if(unsafe.some(item=>{const path=batch?item.path.slice(1):item.path,index=batch?item.path[0]:0;return typeof index==='number'&&metricIndexes.has(index)&&path[0]==='params'&&path[1]==='arguments'&&path[2]==='data';}))throw new WorkbenchError(400,'指标数据中有无法无损表示的 JSON 数字，请将原始数字写成字符串后重试。','metric_number_requires_string');
  }
}
export async function handleWorkbenchMcp(req:Request):Promise<Response>{
  let server:McpServer|undefined;
  try{
    // Even bearer-token browser clients must pass the Origin check when one is supplied.
    if(req.headers.has('origin'))assertWriteOrigin(req);
    const actor=await requireActor(req);assertScope(actor,'mcp:use');
    if(req.method!=='POST')return Response.json({name:'Reader 工作台 MCP',transport:'Streamable HTTP（无会话 JSON）',endpoint:'/api/mcp',message:'请使用支持 Streamable HTTP 的 MCP 客户端，以 Bearer 客户端令牌连接。此服务不提供 GET 事件流或 DELETE 会话。'},{status:405,headers:{Allow:'POST','Cache-Control':'no-store'}});
    await checkMetricMcpJson(req);
    server=createWorkbenchMcpServer(actor);
    const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true,maxRequestBodySize:2_000_000});
    await server.connect(transport);
    const response=await transport.handleRequest(req);
    // JSON-only stateless responses can be fully consumed before disposing the request's server.
    const text=await response.text();
    return new Response(text||null,{status:response.status,statusText:response.statusText,headers:response.headers});
  }catch(error){return rpcError(error);}
  finally{if(server)await server.close().catch(()=>{});}
}
