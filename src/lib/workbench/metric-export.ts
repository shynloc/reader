import {strToU8,zipSync} from 'fflate';
import type {WBRecord} from '@/components/workbench/api';
import type {ScanCoverage} from './record-scan';
import {metricImportRequestBody,parseMetricFile} from './metric-import';

const MAX_ROWS=1000,MAX_BYTES=5_000_000,MAX_ARCHIVE_ROWS=20_000,MAX_ARCHIVE_JSON_BYTES=40_000_000,MAX_REQUEST_BYTES=2_000_000,MAX_RECORD_DATA_BYTES=1_500_000;
const encoder=new TextEncoder();

// Records came over JSON, but reject values JSON.stringify would silently
// alter if a future caller gives us a non-JSON object or unsafe number.
function requireLosslessJson(value:unknown,depth=0,ancestors=new Set<object>()):void {
  if(depth>250)throw new Error('记录嵌套过深，无法生成可复核的导出。');
  if(value===null||typeof value==='string'||typeof value==='boolean')return;
  if(typeof value==='number'){if(!Number.isFinite(value)||Object.is(value,-0)||Math.abs(value)>Number.MAX_SAFE_INTEGER)throw new Error('存在无法无损序列化的数值，请先核对原记录。');return;}
  if(typeof value!=='object')throw new Error('记录含无法无损序列化的字段，请先核对原记录。');
  if(ancestors.has(value))throw new Error('记录存在循环引用，无法导出。');
  if(!Array.isArray(value)&&Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)throw new Error('记录含非 JSON 对象，无法导出。');
  ancestors.add(value);
  if(Array.isArray(value)){for(let i=0;i<value.length;i++){if(!Object.hasOwn(value,i))throw new Error('记录含稀疏数组，无法无损导出。');requireLosslessJson(value[i],depth+1,ancestors);}}
  else for(const item of Object.values(value))requireLosslessJson(item,depth+1,ancestors);
  ancestors.delete(value);
}

export type MetricExportChunk={name:string;content:string;count:number;bytes:number};
export async function prepareMetricExport(records:WBRecord[],accounts:WBRecord[],coverage:ScanCoverage|undefined,accountCoverage:ScanCoverage|undefined,accountId:string):Promise<{chunks:MetricExportChunk[];zip:Uint8Array;count:number}> {
  if(!coverage||coverage.hasMore||coverage.changed||!Number.isSafeInteger(coverage.loaded)||coverage.loaded!==coverage.total||coverage.loaded!==records.length)throw new Error('指标列表尚未完整载入或已变化，请先加载全部并刷新后导出。');
  if(!accountCoverage||accountCoverage.hasMore||accountCoverage.changed||!Number.isSafeInteger(accountCoverage.loaded)||accountCoverage.loaded!==accountCoverage.total||accountCoverage.loaded!==accounts.length)throw new Error('账号列表尚未完整载入或已变化，请先加载全部并刷新后导出。');
  const ids=new Set<string>();for(const row of records){if(row.kind!=='metrics'||typeof row.id!=='string'||!row.id||ids.has(row.id))throw new Error('指标列表包含无效或重复记录，请刷新后重试。');ids.add(row.id);}
  const selected=records.filter(row=>accountId==='all'||row.data.accountId===accountId);
  if(!selected.length)throw new Error('当前账号范围没有可导出的指标记录。');
  if(selected.length>MAX_ARCHIVE_ROWS)throw new Error('一次最多导出 20000 条指标，请按账号分别导出。');
  const batches:string[][]=[];let current:string[]=[],bytes=2,totalBytes=0;
  for(const row of selected){
    // Preserve the displayed record, including any verification observation.
    // That observation is not a portable proof and import ignores the wrapper.
    const record=row;
    try{requireLosslessJson(record);}catch(error){throw new Error('指标 '+row.id+'：'+(error instanceof Error?error.message:'无法无损导出。'));}
    const content=JSON.stringify(record),length=encoder.encode(content).length;
    if(length+2>MAX_BYTES)throw new Error('指标 '+row.id+' 单条超过导入的 5 MB 上限，无法生成可重新导入的分块。');
    if(current.length===MAX_ROWS||bytes+(current.length?1:0)+length>MAX_BYTES){batches.push(current);current=[];bytes=2;}
    totalBytes+=length+(current.length?1:2);if(totalBytes>MAX_ARCHIVE_JSON_BYTES)throw new Error('指标 JSON 总量超过单次 40 MB 上限，请按账号分别导出。');
    bytes+=(current.length?1:0)+length;current.push(content);
  }
  if(current.length)batches.push(current);
  const chunks:MetricExportChunk[]=[];
  for(let i=0;i<batches.length;i++){
    const name=`metrics-${String(i+1).padStart(4,'0')}.json`,content='['+batches[i].join(',')+']',size=encoder.encode(content).length;
    const preview=await parseMetricFile(content,name,accounts,[]);
    const errors=preview.filter(row=>row.error);
    if(errors.length)throw new Error(`分块 ${i+1} 的第 ${errors[0].row} 条未通过导入预览：${errors[0].error}。请先核对记录和账号。`);
    // Import can add up to 100 candidate references from the destination.
    // Check both numeric declaration modes with their maximum legal references,
    // so a destination preview cannot silently exceed the POST size cap.
    const maxReferences=Array.from({length:100},()=>({id:'a'.repeat(128),revision:Number.MAX_SAFE_INTEGER}));
    for(const row of preview){
      if(!Number.isSafeInteger(row.accountRevision)||Number(row.accountRevision)<1)throw new Error(`分块 ${i+1} 的第 ${row.row} 条缺少有效账号修订，请刷新后重试。`);
      const worst={...row,accountRevision:Number.MAX_SAFE_INTEGER,reviewReferences:maxReferences,sourceReview:false};
      for(const declare of [false,true]){
        const body=metricImportRequestBody(worst,declare);
        if(encoder.encode(JSON.stringify(body)).length>MAX_REQUEST_BYTES)throw new Error(`分块 ${i+1} 的第 ${row.row} 条提交请求可能超过 2 MB，请先核对并缩小原始记录。`);
        if(encoder.encode(JSON.stringify(body.data)).length>MAX_RECORD_DATA_BYTES)throw new Error(`分块 ${i+1} 的第 ${row.row} 条导入数据可能超过 1.5 MB，请先核对并缩小原始记录。`);
      }
    }
    chunks.push({name,content,count:batches[i].length,bytes:size});
  }
  const description=['Reader 指标记录导出','范围：'+(accountId==='all'?'所有已载入账号':'指定账号 '+accountId),'记录数量：'+selected.length,'JSON 分块：'+chunks.length,'每个 JSON 文件可在数据中心的导入预览中单独选择；导入前仍须核对账号、数据、重复记录及数字声明。','每条记录含原账号 ID，导入目的工作台须有可匹配的相同账号 ID；默认账号不会覆盖显式的原账号 ID。','这是上次完整扫描的当前指标记录，不是实时事务快照或完整备份。','不包含账号配置、私有素材文件、历史修订或可迁移的输入证明；导入会创建记录，不会恢复原 ID 和历史修订。','记录外层若含输入校验状态，仅为导出时服务器的观察，不是可迁移证明；指标导入不会使用该状态，须重新核对。','显示的来源、日期和数值仅保留工作台当时已有的数据，不保证平台事实。'].join('\n');
  const files:Record<string,Uint8Array>={'README.txt':strToU8(description)};for(const chunk of chunks)files[chunk.name]=strToU8(chunk.content);
  return {chunks,zip:zipSync(files,{level:0}),count:selected.length};
}
