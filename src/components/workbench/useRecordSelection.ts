'use client';
import {useEffect,useRef,useState} from 'react';
import type {WBRecord} from './api';
import {selectionKinds,validSelectionId} from '@/lib/workbench/navigation';

type Store=Record<string,WBRecord[]>;
type Input={page:string;selection?:string;store?:Store;enabled?:boolean};
type SelectionResult={extraRecords:WBRecord[];error:string;loading:boolean};
type ResolverOptions={fetcher?:typeof fetch;signal?:AbortSignal};
function validRecord(value:unknown,kind:string,id:string):value is WBRecord{if(!value||typeof value!=='object')return false;const row=value as WBRecord;return row.id===id&&row.kind===kind&&!!row.data&&typeof row.data==='object'&&!Array.isArray(row.data)&&Number.isSafeInteger(row.revision)&&row.revision>=1;}
/** Bounded lookup for direct links; no polling, no navigation side effects, no automatic retries. */
export async function resolveRecordSelection(input:Input,options:ResolverOptions={}):Promise<Omit<SelectionResult,'loading'>>{
  const id=input.selection,kinds=selectionKinds(input.page,id);if(input.enabled===false||!id)return {extraRecords:[],error:''};if(!validSelectionId(id))return {extraRecords:[],error:'链接中的目标记录标识无效。'};if(!kinds.length)return {extraRecords:[],error:''};
  const fetcher=options.fetcher||fetch,records:WBRecord[]=[],store=input.store||{};let denied=false;
  async function read(kind:string,target:string):Promise<WBRecord|null>{
    if(options.signal?.aborted)throw new DOMException('Selection lookup aborted','AbortError');
    if(!validSelectionId(target))throw new Error('关联记录标识无效，无法定位。');const local=(store[kind]||[]).find(row=>row.id===target);if(local)return local;
    const response=await fetcher('/api/workbench/records/'+kind+'/'+encodeURIComponent(target),{cache:'no-store',signal:options.signal,headers:{Accept:'application/json'}});
    if(options.signal?.aborted)throw new DOMException('Selection lookup aborted','AbortError');
    if(response.status===404)return null;if(response.status===403){denied=true;return null;}
    if(response.status===401)throw new Error('当前会话无法读取目标，请登录后重新打开链接。');
    if(!response.ok)throw new Error('读取目标记录失败，请稍后重新打开链接。');
    const body=await response.json();if(!validRecord(body.item,kind,target))throw new Error('目标记录格式无效，当前版本无法定位。');records.push(body.item);return body.item;
  }
  let target:WBRecord|null=null;
  try{
    for(const kind of kinds){target=await read(kind,id);if(target)break;}
    if(!target)return {extraRecords:[],error:denied?'目标不存在，或当前身份没有访问该类型的权限。':'目标记录已移除或不存在，请检查链接中的标识。'};
    let dependency:{kind:string;id:unknown;label:string}|undefined;
    if(target.kind==='variants')dependency={kind:'projects',id:target.data.projectId,label:'关联创作项目'};
    else if(target.kind==='metrics'||target.kind==='analyses'||input.page==='analytics'&&target.kind==='tasks'&&target.data.type==='publish')if(target.data.accountId)dependency={kind:'accounts',id:target.data.accountId,label:'关联账号'};
    if(dependency){if(!validSelectionId(dependency.id))return {extraRecords:records,error:`已找到目标，但${dependency.label}标识缺失或无效。`};const related=await read(dependency.kind,dependency.id);if(!related)return {extraRecords:records,error:`已找到目标，但${dependency.label}已移除、不存在或无权访问。`};}
    return {extraRecords:records,error:''};
  }catch(error){if(options.signal?.aborted)throw error;return {extraRecords:records,error:error instanceof Error?error.message:'目标加载失败，请重新打开链接。'};}
}

/** Merge returned packages by ID/revision in the parent. Store changes alone never refetch or reopen the selection. */
export function useRecordSelection({page,selection,store,enabled=true}:Input):SelectionResult{
  const latestStore=useRef(store),[result,setResult]=useState<SelectionResult>({extraRecords:[],error:'',loading:false});latestStore.current=store;
  useEffect(()=>{
    const controller=new AbortController();if(!enabled||!selection){setResult({extraRecords:[],error:'',loading:false});return()=>controller.abort();}if(!validSelectionId(selection)){setResult({extraRecords:[],error:'链接中的目标记录标识无效。',loading:false});return()=>controller.abort();}if(!selectionKinds(page,selection).length){setResult({extraRecords:[],error:'',loading:false});return()=>controller.abort();}
    setResult({extraRecords:[],error:'',loading:true});
    void resolveRecordSelection({page,selection,store:latestStore.current,enabled},{signal:controller.signal}).then(value=>{if(!controller.signal.aborted)setResult({...value,loading:false});}).catch(()=>{if(!controller.signal.aborted)setResult({extraRecords:[],error:'目标加载失败，请重新打开链接。',loading:false});});
    return()=>controller.abort();
  },[page,selection,enabled]);
  return result;
}
