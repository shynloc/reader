import {query} from '../db';
import {assertScope,requireOwner} from './auth';
import {WorkbenchError} from './errors';
import {ensureWorkbenchSchema} from './schema';
import {isRecordKind,recordKinds,type Actor,type RecordKind,type WBRecord} from './types';
import {projectMetricInputRecords} from './records';

export type WorkbenchSearchInput={q?:unknown;kind?:unknown;limit?:unknown;offset?:unknown};
export type WorkbenchSearchResult={items:WBRecord[];total:number;nextOffset:number|null};
function integer(value:unknown,fallback:number,minimum:number,maximum:number,name:string){
  if(value===undefined||value===null)return fallback;
  const number=typeof value==='number'?value:typeof value==='string'&&/^\d+$/.test(value)?Number(value):NaN;
  if(!Number.isSafeInteger(number)||number<minimum||number>maximum)throw new WorkbenchError(400,`${name} 必须是 ${minimum} 至 ${maximum} 的整数。`,'invalid_search_pagination');return number;
}
const stamp=(value:Date|string)=>value instanceof Date?value.toISOString():value;
const literalLike=(value:string)=>'%'+value.replace(/[\\%_]/g,character=>'\\'+character)+'%';
/** Search all readable business values in PostgreSQL, independently of the UI's loaded records. */
export async function searchWorkbench(actor:Actor,input:WorkbenchSearchInput):Promise<WorkbenchSearchResult>{
  if(!input||typeof input!=='object'||Array.isArray(input))throw new WorkbenchError(400,'搜索参数需要对象。','invalid_search');
  const q=typeof input.q==='string'?input.q.trim():'';
  if(!q||q.length>200||Buffer.byteLength(q,'utf8')>800||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(q))throw new WorkbenchError(400,'请输入1至200字的有效工作台搜索词。','invalid_search_query');
  const limit=integer(input.limit,30,1,100,'limit'),offset=integer(input.offset,0,0,1000000,'offset');
  let kinds:RecordKind[];
  if(input.kind!==undefined&&input.kind!==null&&input.kind!==''){
    if(typeof input.kind!=='string'||!isRecordKind(input.kind))throw new WorkbenchError(400,'未知记录类型，无法搜索。','invalid_search_kind');
    if(input.kind==='publicationBatches')requireOwner(actor);assertScope(actor,input.kind+':read');kinds=[input.kind];
  }else{
    kinds=recordKinds.filter(kind=>kind!=='publicationBatches'&&(actor.type==='owner'||actor.scopes.includes('*')||actor.scopes.includes(kind+':read')));
    if(!kinds.length)throw new WorkbenchError(403,'当前身份没有业务记录的读取权限。','insufficient_scope');
  }
  await ensureWorkbenchSchema();
  // #>> '{}' searches decoded scalar values, so a literal Windows path or a
  // percent/underscore is not confused with JSON escaping or SQL wildcards.
  // Only secret *names* are joined; encrypted blobs are never selected or searched.
  const result=await query<{total:string;id:string|null;kind:RecordKind;data:WBRecord['data'];revision:number;created_at:Date|string;updated_at:Date|string;secret_names:string[]}>(`
    WITH matched AS MATERIALIZED (
      SELECT r.id,r.kind,r.data,r.revision,r.created_at,r.updated_at
      FROM wb_records r
      WHERE r.deleted_at IS NULL AND r.kind=ANY($1::text[])
        AND (r.id ILIKE $2 ESCAPE chr(92) OR EXISTS (
          SELECT 1 FROM jsonb_path_query(CASE WHEN r.kind='metrics' THEN r.data-'_metricInputProof' ELSE r.data END,'strict $.** ? (@.type() != "object" && @.type() != "array")') scalar(value)
          WHERE (scalar.value #>> '{}') ILIKE $2 ESCAPE chr(92)
        ))
    )
    SELECT stats.total,p.id,p.kind,p.data,p.revision,p.created_at,p.updated_at,COALESCE(s.names,'[]'::jsonb) AS secret_names
    FROM (SELECT COUNT(*)::text AS total FROM matched) stats
    LEFT JOIN (SELECT * FROM matched ORDER BY updated_at DESC,id LIMIT $3 OFFSET $4) p ON TRUE
    LEFT JOIN wb_record_secrets s ON s.record_id=p.id
    ORDER BY p.updated_at DESC,p.id
  `,[kinds,literalLike(q),limit,offset]);
  const total=Number(result.rows[0]?.total||0),items=result.rows.filter(row=>row.id!==null).map(row=>({id:row.id!,kind:row.kind,data:row.data,revision:row.revision,createdAt:stamp(row.created_at),updatedAt:stamp(row.updated_at),secretsConfigured:row.secret_names||[]}));
  return {items:await projectMetricInputRecords(items),total,nextOffset:offset+items.length<total?offset+items.length:null};
}
