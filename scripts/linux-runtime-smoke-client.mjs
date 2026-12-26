/** HTTP checks for the isolated Linux fixture. No configured platform is called. */
import {createHash} from 'node:crypto';
import {get as httpGet} from 'node:http';

const check=(value,code)=>{if(!value)throw new Error('Linux HTTP fixture assertion failed: '+code);};
const hash=value=>createHash('sha256').update(value).digest('hex');
export function assertLinuxSmokeOrigin(value){
  const url=new URL(value);
  check(url.protocol==='http:'&&url.hostname==='127.0.0.1'&&Number(url.port)>=1024&&url.port!=='5588'&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash,'loopback_fixture_origin');
  return url.origin;
}
/** @returns {Promise<{ok:boolean,status?:number,errorCode?:string}>} */
export async function linuxFixtureHealthProbe(origin){
  origin=assertLinuxSmokeOrigin(origin);
  return new Promise(resolve=>{
    let finished=false;const finish=value=>{if(!finished){finished=true;resolve(value);}};
    const request=httpGet(new URL(origin+'/api/health'),{agent:false,timeout:2000},response=>{
      let body='';response.on('data',bytes=>{body+=bytes;if(body.length>4096)request.destroy();});response.on('end',()=>{let value;try{value=JSON.parse(body);}catch{}finish({ok:response.statusCode===200&&value?.ok===true,status:response.statusCode});});response.on('error',()=>finish({ok:false,errorCode:'response_error'}));response.on('close',()=>finish({ok:false,errorCode:'response_closed'}));
    });
    request.on('timeout',()=>request.destroy(new Error('probe_timeout')));request.on('error',error=>finish({ok:false,errorCode:['ECONNREFUSED','ECONNRESET','ETIMEDOUT'].includes(error.code)?error.code:'probe_error'}));
  });
}
function requester({origin,originHeader},state){
  origin=assertLinuxSmokeOrigin(origin);originHeader=assertLinuxSmokeOrigin(originHeader);
  return async(path,method='GET',body,headers={},authenticated=true)=>{
    check(path.startsWith('/')&&!path.startsWith('//'),'fixture_path');
    const raw=body instanceof Uint8Array;
    const response=await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(30000),headers:{origin:originHeader,...(authenticated&&state.cookie?{cookie:state.cookie}:{}),...(body===undefined||raw?{}:{'content-type':'application/json'}),...headers},...(body===undefined?{}:{body:raw?body:JSON.stringify(body)})});
    const bytes=new Uint8Array(await response.arrayBuffer()),text=new TextDecoder().decode(bytes);let value;try{value=JSON.parse(text);}catch{}
    return {status:response.status,response,bytes,text,value};
  };
}
/** Credentials and returned state stay only in the calling process, never in its evidence report. */
export async function firstLinuxSmokePhase(options){
  check(/^[a-f0-9]{24}$/.test(options.fixtureId),'fixture_id');
  const [{default:sharp},{Client},{StreamableHTTPClientTransport}]=await Promise.all([import('sharp'),import('@modelcontextprotocol/sdk/client/index.js'),import('@modelcontextprotocol/sdk/client/streamableHttp.js')]);
  const state={cookie:'',origin:assertLinuxSmokeOrigin(options.origin),fixtureId:options.fixtureId},request=requester(options,state),phases=[];
  let result=await request('/api/health','GET',undefined,{},false);check(result.status===200,'database_readiness');
  result=await request('/api/workbench/auth/status','GET',undefined,{},false);check(result.value?.initialized===false,'new_database_has_no_owner');
  result=await request('/api/workbench/records/projects','GET',undefined,{},false);check(result.status===401,'anonymous_private_records_denied');
  state.identity={email:'linux-fixture-'+options.fixtureId+'@example.test',name:'Isolated Linux fixture',password:options.ownerPassword};
  result=await request('/api/workbench/auth/setup','POST',state.identity,{},false);check(result.status===403,'production_owner_token_gate');
  result=await request('/api/workbench/auth/setup','POST',state.identity,{'x-setup-token':options.bootstrap},false);check(result.status===201,'owner_setup');
  const cookie=result.response.headers.get('set-cookie')||'';check(/HttpOnly/.test(cookie)&&/SameSite=Strict/.test(cookie),'owner_cookie_flags');state.cookie=cookie.split(';')[0];phases.push('production_owner_gate_and_cookie');
  state.privateTitle='PRIVATE-LINUX-FIXTURE-'+options.fixtureId;
  result=await request('/api/workbench/records/projects','POST',{data:{title:state.privateTitle,body:'Original Linux fixture draft',context:'Isolated fixture evidence'}});check(result.status===201,'project_create');state.projectId=result.value.item.id;
  result=await request('/api/workbench/records/projects/'+state.projectId,'PATCH',{revision:1,data:{body:'Persisted Linux fixture draft'}});check(result.status===200&&result.value.item.revision===2,'cas_revision');
  result=await request('/api/workbench/records/projects/'+state.projectId,'PATCH',{revision:1,data:{body:'Must not overwrite'}});check(result.status===409,'stale_cas_denied');
  result=await request('/api/workbench/ai','POST',{task:'creation',projectId:state.projectId,prompt:'No external model is configured for this fixture'});check(result.status===409,'unconfigured_model_honest_failure');phases.push('rest_project_conflict_and_unconfigured_ai');
  const image=await sharp({create:{width:3,height:2,channels:3,background:'#0030a7'}}).png().toBuffer();state.imageHash=hash(image);
  result=await request('/api/workbench/assets','POST',image,{'content-type':'image/png','x-file-name':'linux-fixture-original.png'});check(result.status===201,'linux_sharp_private_upload');state.assetId=result.value.item.id;state.assetStorageKey=result.value.item.data.storageKey;
  check(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.png$/.test(state.assetStorageKey)&&state.assetId==='asset-'+state.assetStorageKey.slice(0,-4),'uploaded_png_fixed_storage_key');
  result=await request('/api/workbench/assets/'+state.assetId,'GET',undefined,{},false);check(result.status===401,'private_original_anonymous_denied');
  result=await request('/api/workbench/assets/'+state.assetId);check(result.status===200&&hash(result.bytes)===state.imageHash&&/private/.test(result.response.headers.get('cache-control')||''),'private_original_bytes');phases.push('linux_private_original_upload_and_sha256');
  result=await request('/api/workbench/agents','POST',{name:'Linux fixture scoped Agent',scopes:['mcp:use','articles:read','articles:write','tasks:read','tasks:write']});check(result.status===201,'fixture_agent_create');state.agent=result.value.item;
  const client=new Client({name:'Isolated Linux runtime smoke',version:'1.0'});
  try{
    await client.connect(new StreamableHTTPClientTransport(new URL(options.origin+'/api/mcp'),{requestInit:{headers:{authorization:'Bearer '+state.agent.token}}}));
    const tools=(await client.listTools()).tools.map(tool=>tool.name);check(tools.includes('create_article')&&!tools.includes('execute_publication'),'mcp_scope_projection');
    const input={data:{title:state.privateTitle+' article',url:'https://example.test/linux-fixture/'+options.fixtureId,source:'Isolated Linux fixture'},idempotencyKey:'linux-fixture-article-001'};
    const first=await client.callTool({name:'create_article',arguments:input}),second=await client.callTool({name:'create_article',arguments:input});check(!first.isError&&!second.isError&&first.structuredContent?.item?.id===second.structuredContent?.item?.id,'mcp_http_idempotency');
    result=await request('/api/workbench/records/articles/'+first.structuredContent.item.id);check(result.status===200,'mcp_and_rest_same_article');
  }finally{await client.close();}
  result=await request('/api/analytics','GET',undefined,{},false);check(result.status===401,'anonymous_owner_analytics_denied');
  result=await request('/api/analytics','GET',undefined,{authorization:'Bearer '+state.agent.token},false);check(result.status===403,'agent_owner_analytics_denied');
  for(const path of ['/daily','/status','/api/status','/rss.xml']){result=await request(path,'GET',undefined,{},false);check(result.status===200&&!result.text.includes(state.privateTitle)&&!result.text.includes(state.projectId),'public_boundary_'+path);}
  result=await request('/?page=create&id='+state.projectId,'GET',undefined,{},false);check(result.status===200&&!result.text.includes(state.privateTitle),'anonymous_shell_private_boundary');
  const scripts=[...result.text.matchAll(/src="([^\"]+\.js[^\"]*)"/g)].map(match=>match[1]);check(scripts.length>0,'built_javascript_referenced');result=await request(scripts[0],'GET',undefined,{},false);check(result.status===200&&/javascript/.test(result.response.headers.get('content-type')||''),'linux_static_assets_served');
  for(let i=0;i<60;i++){result=await request('/api/workbench/health');if(result.value?.worker?.lastCompletedAt)break;await new Promise(resolve=>setTimeout(resolve,250));}check(!!result.value?.worker?.lastCompletedAt,'production_worker_heartbeat');phases.push('sdk_mcp_scope_public_boundaries_static_worker');
  return {state,phases};
}
export async function verifyLinuxSymlinkResponse(options,state){
  const result=await requester(options,state)('/api/workbench/assets/'+state.assetId);
  check(result.status===400&&result.value?.code==='invalid_asset_path','linux_symlink_rejected_invalid_asset_path');
  return {httpStatus:result.status,code:result.value.code};
}
export async function verifyLinuxOriginalRestored(options,state){
  const result=await requester(options,state)('/api/workbench/assets/'+state.assetId);
  check(result.status===200&&hash(result.bytes)===state.imageHash,'linux_symlink_original_restored_sha256');return {restored:true,sha256:state.imageHash};
}
export async function verifyLinuxHermesReports(options,state,bridge){
  const roles=['reader-digest','content-ops','x-ops'],request=requester(options,state);
  check(bridge&&Array.isArray(bridge.reports)&&bridge.reports.length===3&&new Set(bridge.reports.map(item=>item.id)).size===3,'hermes_three_distinct_cli_reports');
  const observed=[];
  for(const role of roles){
    const proof=bridge.reports.find(item=>item.role===role);check(proof&&proof.id===proof.repeatedId&&proof.revision===1&&proof.repeatedRevision===1,'hermes_role_receipt_reused');
    const record=await request('/api/workbench/records/tasks/'+proof.id);check(record.status===200&&record.value?.item?.data.type==='agent-run'&&record.value.item.data.role===role&&record.value.item.data.captureMode==='historical'&&record.value.item.data.status==='completed','hermes_cli_report_saved_by_rest');
    const history=await request('/api/workbench/records/tasks/'+proof.id+'/history');check(history.status===200&&history.value?.items?.length===1&&history.value.items[0].actorId===state.agent.id,'hermes_report_server_actor_history');
    observed.push({role,id:proof.id,revision:1,idempotent:true});
  }
  const health=await request('/api/workbench/health');check(health.status===200,'hermes_private_health_available');
  for(const proof of observed){const report=health.value?.maintenanceAgents?.reports?.find(item=>item.taskId===proof.id);check(report&&report.role===proof.role&&report.actorId===state.agent.id&&report.captureMode==='historical'&&report.status==='stale'&&report.reportedStatus==='completed','hermes_shared_actor_three_health_roles');}
  return {actorId:state.agent.id,reports:observed,serverActorHistoryVerified:true,historicalEvidence:true,actualHermesCalled:false};
}
export async function restartedLinuxSmokePhase(options,state){
  check(state.origin===assertLinuxSmokeOrigin(options.origin)&&state.fixtureId===options.fixtureId,'same_fixture_restart');
  const request=requester(options,state);let result=await request('/api/workbench/records/projects/'+state.projectId);check(result.status===200&&result.value?.item?.data.body==='Persisted Linux fixture draft','session_and_draft_survive_container_recreation');
  result=await request('/api/workbench/assets/'+state.assetId);check(result.status===200&&hash(result.bytes)===state.imageHash,'original_survives_media_volume_remount');
  result=await request('/api/workbench/auth/login','POST',state.identity,{},false);check(result.status===200,'owner_login_after_bootstrap_removal');state.cookie=(result.response.headers.get('set-cookie')||'').split(';')[0];
  result=await request('/api/workbench/records/articles','GET',undefined,{authorization:'Bearer '+state.agent.token},false);check(result.status===200,'agent_survives_pg_recreation');
  result=await request('/api/workbench/agents/'+state.agent.id,'DELETE');check(result.status===200,'agent_revocation');
  result=await request('/api/workbench/records/articles','GET',undefined,{authorization:'Bearer '+state.agent.token},false);check(result.status===401,'revoked_agent_denied');
  result=await request('/api/workbench/auth/logout','POST',{});check(result.status===200,'owner_logout');result=await request('/api/workbench/records/projects/'+state.projectId);check(result.status===401,'logged_out_cookie_denied');
  return {phases:['new_containers_same_pg_and_media_volumes','owner_login_without_setup_token','agent_revocation_and_logout'],privateMediaSha256:state.imageHash};
}
