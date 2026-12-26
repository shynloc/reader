import {canonical} from './idempotency-canonical';

export type CreateAttempt={key:string;ownerId:string;data:Record<string,unknown>;identityMismatch?:true};
const legacyKey='reader-workbench-wechat-preset-pending-v1';
const mismatches=new Set<string>();
const ownerKey=(ownerId:string)=>{if(!/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(ownerId))throw new Error('所有者标识无效。');return legacyKey+':'+encodeURIComponent(ownerId);};
export function pendingAttempt(value:string):CreateAttempt{
  const raw=JSON.parse(value);if(!raw||typeof raw!=='object'||typeof raw.key!=='string'||!/^[0-9a-f-]{36}$/i.test(raw.key)||typeof raw.ownerId!=='string')throw new Error('待核对的预设创建记录无法识别。');
  ownerKey(raw.ownerId);if(!raw.data||typeof raw.data!=='object'||Array.isArray(raw.data)||JSON.stringify(raw.data).length>4096)throw new Error('待核对请求内容无效。');if(raw.identityMismatch!==undefined&&raw.identityMismatch!==true)throw new Error('待核对身份状态无效。');return {key:raw.key,ownerId:raw.ownerId,data:raw.data,...(raw.identityMismatch===true||mismatches.has(raw.ownerId+':'+raw.key)?{identityMismatch:true as const}:{})};
}
const same=(a:CreateAttempt,b:CreateAttempt)=>a.ownerId===b.ownerId&&a.key===b.key&&canonical(a.data)===canonical(b.data);
/** Migrate only the matching owner's legacy entry. Never overwrite another pending operation. */
export function readOwnerPending(storage:Storage,ownerId:string):CreateAttempt|null{
  const key=ownerKey(ownerId),existingRaw=storage.getItem(key),legacyRaw=storage.getItem(legacyKey);
  let current=existingRaw?pendingAttempt(existingRaw):null;if(current&&current.ownerId!==ownerId)throw new Error('待核对记录身份不匹配。');
  if(legacyRaw){const legacy=pendingAttempt(legacyRaw);if(legacy.ownerId===ownerId){if(current&&!same(current,legacy))throw new Error('同一所有者有多个待核对记录，请先核对。');if(!current){storage.setItem(key,JSON.stringify(legacy));current=legacy;}storage.removeItem(legacyKey);}}
  return current;
}
export function beginOwnerPending(storage:Storage,attempt:CreateAttempt){
  if(readOwnerPending(storage,attempt.ownerId))throw new Error('已有待核对的创建请求，请先处理。');
  storage.setItem(ownerKey(attempt.ownerId),JSON.stringify(attempt));
}
export function removeOwnerPending(storage:Storage,attempt:CreateAttempt):boolean{
  const current=readOwnerPending(storage,attempt.ownerId);if(!current||current.identityMismatch||!same(current,attempt))return false;
  storage.removeItem(ownerKey(attempt.ownerId));mismatches.delete(attempt.ownerId+':'+attempt.key);return true;
}
export function markOwnerPendingMismatch(storage:Storage,attempt:CreateAttempt){
  mismatches.add(attempt.ownerId+':'+attempt.key);const current=readOwnerPending(storage,attempt.ownerId);if(!current||!same(current,attempt))throw new Error('待核对记录已变化。');storage.setItem(ownerKey(attempt.ownerId),JSON.stringify({...current,identityMismatch:true}));
}
export function clearOwnerPendingMismatch(storage:Storage,attempt:CreateAttempt){
  const current=readOwnerPending(storage,attempt.ownerId);if(!current||!same(current,attempt))throw new Error('待核对记录已变化。');const {identityMismatch:_,...clean}=current;storage.setItem(ownerKey(attempt.ownerId),JSON.stringify(clean));mismatches.delete(attempt.ownerId+':'+attempt.key);
}
