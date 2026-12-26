import {WorkbenchError} from './errors';
import type {RecordData} from './types';

function option<T extends string>(value:unknown,allowed:readonly T[],fallback:T):T{
  if(value===undefined)return fallback;
  if(typeof value!=='string'||!allowed.includes(value as T))throw new WorkbenchError(400,'模型请求协议选项无效，请检查认证、输出参数和思考模式。','model_protocol_invalid');
  return value as T;
}

/** Pure server-side request construction; credentials are supplied by the authorized caller. */
export function buildOpenAICompatibleRequest(input:{model:RecordData;apiKey?:string;messages:unknown[];outputLimit:number}){
  const {model,apiKey,messages,outputLimit}=input;
  const authMode=option(model.authMode,['bearer','api-key'] as const,'bearer');
  const outputTokenField=option(model.outputTokenField,['max_tokens','max_completion_tokens'] as const,'max_tokens');
  const thinkingMode=option(model.thinkingMode,['default','enabled','disabled'] as const,'default');
  const base=typeof model.baseUrl==='string'?model.baseUrl:'';let url:URL;
  try{url=new URL(base);}catch{throw new WorkbenchError(400,'模型服务地址无效。','model_endpoint_invalid');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||/[?#]/.test(base)||/^\s*https?:\/\/[^/?#]*@/i.test(base))throw new WorkbenchError(400,'模型基础地址不能携带凭据、查询参数或片段，请在独立密钥字段配置。','model_endpoint_invalid');
  url.pathname=url.pathname.replace(/\/+$/,'')+'/chat/completions';
  if(typeof model.model!=='string'||!model.model.trim()||model.model.length>200||!Array.isArray(messages)||!Number.isInteger(outputLimit)||outputLimit<1||outputLimit>128000)throw new WorkbenchError(400,'模型名称、消息或输出上限无效。','model_request_invalid');
  if(apiKey!==undefined&&(typeof apiKey!=='string'||apiKey.length>30000||/[\r\n]/.test(apiKey)))throw new WorkbenchError(400,'模型凭据格式无效，请检查独立密钥字段。','model_credentials_invalid');
  const headers:Record<string,string>={'Content-Type':'application/json','Accept':'application/json'};
  if(apiKey)headers[authMode==='api-key'?'api-key':'Authorization']=authMode==='api-key'?apiKey:'Bearer '+apiKey;
  const body={model:model.model,messages,stream:false,[outputTokenField]:outputLimit,...(thinkingMode==='default'?{}:{thinking:{type:thinkingMode}})};
  return {url,headers,body:JSON.stringify(body)};
}
