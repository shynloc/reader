export type RecordData = Record<string, any>;
export type WBRecord = { id: string; kind: string; data: RecordData; revision: number; createdAt: string; updatedAt: string; secretsConfigured?: string[];collectionOrigins?:import('@/lib/workbench/article-sources-shared').ArticleCollectionSource[];metricInputVerification?:Record<string,{status:'verified';actorType:'owner'|'agent';actorId:string;decimalText:string;issuedRevision:number;accountRevision:number}> };
export type PageProps = { store: Record<string, WBRecord[]>; refresh: () => Promise<void>; refreshStrict?: () => Promise<void>; ownerId?:string; notify: (message: string) => void; navigate: (page: string, id?: string) => void; selection?: string; registerLeaveGuard?:(guard:import('@/lib/workbench/leave-guard').LeaveGuard)=>()=>void; leaving?:boolean;coverage?:Record<string,import('@/lib/workbench/record-scan').ScanCoverage>;loadMore?:(kind:string)=>Promise<void> };
export const kinds = ['articles','sources','topics','projects','variants','accounts','metrics','tasks','connectors','models','search','assets','analyses','formatPresets'] as const;
export class WorkbenchApiError extends Error {
  constructor(message:string,readonly status:number,readonly code?:string){super(message);this.name='WorkbenchApiError';}
}
export async function api(path: string, options: RequestInit = {}) {
  const response = await fetch('/api/workbench/' + path, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers }, cache: 'no-store' });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new WorkbenchApiError(body.error || body.message || `请求失败 (${response.status})`,response.status,typeof body.code==='string'?body.code:undefined);
  return body;
}
export async function save(kind: string, data: RecordData, item?: WBRecord, idempotencyKey?:string,expectedOwnerId?:string) {
  const body = await api('records/' + kind + (item ? '/' + item.id : ''), {
    method: item ? 'PATCH' : 'POST', headers: item ? (expectedOwnerId?{'X-Workbench-Expected-Owner':expectedOwnerId}:{}) : { 'Idempotency-Key': idempotencyKey || crypto.randomUUID(),...(expectedOwnerId?{'X-Workbench-Expected-Owner':expectedOwnerId}:{}) },
    body: JSON.stringify(item ? { data, revision: item.revision } : { data }),
  });
  return body.item as WBRecord;
}
export async function remove(kind: string, item: WBRecord) {
  return api('records/' + kind + '/' + item.id + '?revision=' + item.revision, { method: 'DELETE' });
}
export function download(name: string, content: string, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([content], {type})); const a = document.createElement('a'); a.href=url; a.download=name; a.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
}
