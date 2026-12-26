import type {PoolClient} from 'pg';
import type {RecordData} from './types';
import {WorkbenchError} from './errors';

export type MetricSource={accountId:string;hash:string;row:number};
export function metricSource(data:RecordData):MetricSource|null{
  const {accountId,importSourceTextHash:hash,importSourceRow:row}=data;
  return typeof accountId==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(accountId)&&typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash)&&typeof row==='number'&&Number.isSafeInteger(row)&&row>=1&&row<=1000?{accountId,hash,row}:null;
}
// A legacy string row is only a possible source, but must participate in conflict review.
export function metricSourceCandidate(data:RecordData):MetricSource|null{
  const row=data.importSourceRow;
  if(typeof row==='string'&&/^[1-9][0-9]{0,3}$/.test(row))return metricSource({...data,importSourceRow:Number(row)});
  return metricSource(data);
}
export const sameMetricSource=(a:MetricSource|null,b:MetricSource|null)=>!!a&&!!b&&a.accountId===b.accountId&&a.hash===b.hash&&a.row===b.row;

// This persistent sentinel uses the existing schema. Always lock it before record or receipt rows.
export async function lockMetricMutations(client:PoolClient){
  await client.query("INSERT INTO wb_idempotency(actor_id,operation,key,fingerprint) VALUES('system:metric-source','metric-source-lock','global','metric-source-lock-v1') ON CONFLICT DO NOTHING");
  await client.query("SELECT key FROM wb_idempotency WHERE actor_id='system:metric-source' AND operation='metric-source-lock' AND key='global' FOR UPDATE");
}
export async function assertUnoccupiedMetricSource(client:PoolClient,source:MetricSource|null,excludeId?:string){
  if(!source)return;
  const result=await client.query("SELECT id,deleted_at FROM wb_records WHERE kind='metrics' AND data->>'accountId'=$1 AND data->>'importSourceTextHash'=$2 AND data->>'importSourceRow'=$3 AND ($4::text IS NULL OR id<>$4) ORDER BY deleted_at NULLS LAST LIMIT 1",[source.accountId,source.hash,String(source.row),excludeId??null]);
  if(result.rows.length)throw new WorkbenchError(409,result.rows[0].deleted_at?'该来源存在归档指标；导入预览无法核对归档记录，请先核对历史数据。':'该来源已有指标记录，请在指标导入预览中核对并明确决定是否另存。','metric_import_source_conflict');
}
export async function assertNoArchivedMetricSource(client:PoolClient,source:MetricSource){
  const result=await client.query("SELECT id FROM wb_records WHERE kind='metrics' AND deleted_at IS NOT NULL AND data->>'accountId'=$1 AND data->>'importSourceTextHash'=$2 AND data->>'importSourceRow'=$3 LIMIT 1",[source.accountId,source.hash,String(source.row)]);
  if(result.rows.length)throw new WorkbenchError(409,'该来源存在归档指标；导入预览无法核对归档记录，请先核对历史数据。','metric_import_source_conflict');
}
