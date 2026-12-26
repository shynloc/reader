import {query,withTransaction} from '../db';
import {ensureWorkbenchSchema} from './schema';
import {WorkbenchError} from './errors';

type DraftState={native_key:string;head_task_id:string;operation_task_id:string|null;operation_action:string|null;public_task_id:string|null;revision:number};
const shared=globalThis as unknown as {wbNativeDraftSchema?:Promise<void>};
async function ensure(){
  if(!shared.wbNativeDraftSchema)shared.wbNativeDraftSchema=(async()=>{await ensureWorkbenchSchema();await withTransaction(async client=>{await client.query('LOCK TABLE wb_records IN SHARE UPDATE EXCLUSIVE MODE');await client.query(`CREATE TABLE IF NOT EXISTS wb_publication_draft_state(native_key TEXT PRIMARY KEY,head_task_id TEXT NOT NULL,operation_task_id TEXT,operation_action TEXT,public_task_id TEXT,revision INTEGER NOT NULL DEFAULT 1,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);});})().catch(error=>{shared.wbNativeDraftSchema=undefined;throw error;});return shared.wbNativeDraftSchema;
}
/** Server-only native resource fence; never accept a key supplied by an API client. */
export async function nativeDraftState(key:string,sourceTaskId:string){await ensure();await query('INSERT INTO wb_publication_draft_state(native_key,head_task_id) VALUES($1,$2) ON CONFLICT(native_key) DO NOTHING',[key,sourceTaskId]);return (await query<DraftState>('SELECT * FROM wb_publication_draft_state WHERE native_key=$1',[key])).rows[0];}
export async function claimNativeDraft(key:string,sourceTaskId:string,taskId:string,action:'publish'|'update-draft'){
  await ensure();return withTransaction(async client=>{
    await client.query('INSERT INTO wb_publication_draft_state(native_key,head_task_id) VALUES($1,$2) ON CONFLICT(native_key) DO NOTHING',[key,sourceTaskId]);
    const row=(await client.query<DraftState>('SELECT * FROM wb_publication_draft_state WHERE native_key=$1 FOR UPDATE',[key])).rows[0];
    if(row.public_task_id&&row.public_task_id!==taskId)throw new WorkbenchError(409,'此平台草稿已有公开发布任务，请核验原任务，禁止重复发送。','draft_publication_exists',{taskId:row.public_task_id});
    if(action==='update-draft'&&row.public_task_id)throw new WorkbenchError(409,'此草稿已进入公开发布流程，不能继续修改。','draft_publication_exists',{taskId:row.public_task_id});
    if(row.head_task_id!==sourceTaskId)throw new WorkbenchError(409,'平台草稿已有更新记录，请使用最新草稿任务。','draft_superseded',{taskId:row.head_task_id});
    if(row.operation_task_id&&row.operation_task_id!==taskId)throw new WorkbenchError(409,'平台草稿已有执行中或待核验的操作，不能并行提交。','draft_operation_pending',{taskId:row.operation_task_id});
    await client.query('UPDATE wb_publication_draft_state SET operation_task_id=$2,operation_action=$3,public_task_id=CASE WHEN $3=$4 THEN $2 ELSE public_task_id END,revision=revision+1,updated_at=NOW() WHERE native_key=$1',[key,taskId,action,'publish']);return row;
  });
}
export async function completeNativeDraft(key:string,taskId:string,action:'publish'|'update-draft'){
  await ensure();const result=await query('UPDATE wb_publication_draft_state SET head_task_id=CASE WHEN $3=$4 THEN $2 ELSE head_task_id END,operation_task_id=NULL,operation_action=NULL,revision=revision+1,updated_at=NOW() WHERE native_key=$1 AND operation_task_id=$2 RETURNING native_key',[key,taskId,action,'update-draft']);
  if(!result.rows.length){const row=(await query<DraftState>('SELECT * FROM wb_publication_draft_state WHERE native_key=$1',[key])).rows[0];if(row&&!row.operation_task_id&&(action==='publish'?row.public_task_id===taskId:row.head_task_id===taskId))return;throw new WorkbenchError(409,'平台草稿操作归属已变化，需要核验结果。','draft_operation_changed');}
}
