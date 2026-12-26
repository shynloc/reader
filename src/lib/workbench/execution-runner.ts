import {reserveExecution,finishExecution,type ExecutionTask} from './execution-policy';
import {WorkbenchError} from './errors';
import type {Actor} from './types';

/** Conservative reservation, never reported as provider usage or a monetary bill. */
export function modelTokenReservation(messages:unknown,outputLimit:number){return Buffer.byteLength(JSON.stringify(messages),'utf8')+4096+outputLimit;}
export function modelOutputLimit(value:unknown,fallback=4096){const limit=value===undefined?fallback:Number(value);if(!Number.isInteger(limit)||limit<1||limit>128000)throw new WorkbenchError(400,'模型输出Token上限需要1至128000的整数。','model_token_limit_invalid');return limit;}
export function reportedUsage(value:unknown){
 if(!value||typeof value!=='object'||Array.isArray(value))return undefined;const raw=value as Record<string,unknown>,safe:Record<string,number>={};
 for(const field of ['total_tokens','prompt_tokens','completion_tokens','input_tokens','output_tokens'])if(raw[field]!==undefined){if(!Number.isSafeInteger(raw[field])||Number(raw[field])<0||Number(raw[field])>1_000_000_000)return undefined;safe[field]=Number(raw[field]);}
 const input=safe.input_tokens??safe.prompt_tokens,output=safe.output_tokens??safe.completion_tokens;
 if(safe.total_tokens!==undefined&&input!==undefined&&output!==undefined&&safe.total_tokens<input+output)return undefined;
 return Object.keys(safe).length?safe:undefined;
}
export async function withExecutionBudget<T>(actor:Actor,task:ExecutionTask,resourceId:string,maxTokens:number,operation:()=>Promise<{value:T;usage?:unknown}>):Promise<T>{
 const receipt=await reserveExecution(actor,{task,resourceId,maxTokens});
 try{const {value,usage}=await operation();await finishExecution(receipt,{status:'succeeded',usage:reportedUsage(usage)});return value;}
 catch(error){await finishExecution(receipt,{status:'failed',errorCode:error instanceof WorkbenchError?error.code:'upstream_unavailable'}).catch(()=>{});throw error;}
}
export async function readModelJSON(response:Response,maximum=2_000_000){
 if(Number(response.headers.get('content-length')||0)>maximum){await response.body?.cancel();throw new WorkbenchError(502,'模型响应过大，请缩小生成范围。','model_response_too_large');}
 const reader=response.body?.getReader();if(!reader)throw new WorkbenchError(502,'模型返回空响应。','model_response_invalid');let size=0;const chunks:Uint8Array[]=[];
 try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maximum){await reader.cancel();throw new WorkbenchError(502,'模型响应过大，请缩小生成范围。','model_response_too_large');}chunks.push(value);}}finally{reader.releaseLock();}
 try{return JSON.parse(Buffer.concat(chunks,size).toString('utf8'));}catch{throw new WorkbenchError(502,'模型未返回有效JSON。','model_response_invalid');}
}
