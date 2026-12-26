'use client';
import {useState} from 'react';
import {jsonNumberRoundTrips,parseMetricJSONLossless} from '@/lib/workbench/metric-import-numbers';
import {api,type PageProps} from './api';
import {Panel,Tag} from './UI';

export function BackupRestore({refresh,notify}:Pick<PageProps,'refresh'|'notify'>){
  const [backup,setBackup]=useState<unknown>(),[preview,setPreview]=useState<any>(),[busy,setBusy]=useState(false),[name,setName]=useState('');
  async function read(file:File){
    setBackup(undefined);setPreview(undefined);setName('');
    if(file.size>25_000_000){notify('备份超过25MB，请拆分导入。');return;}
    setBusy(true);
    try{
      const raw=await file.text(),parsed=parseMetricJSONLossless(raw);
      if(parsed.numberTokens.some(item=>!jsonNumberRoundTrips(item.token)))throw new Error('备份包含无法无损表示的 JSON 数字，请先将对应原始数字改为字符串并核对字段类型。');
      const value:unknown=JSON.parse(raw.replace(/^\uFEFF/,'')),plan=await api('backup-preview',{method:'POST',body:JSON.stringify({backup:value})});
      setBackup(value);setName(file.name);setPreview(plan);
    }catch(e){notify((e as Error).message);}finally{setBusy(false);}
  }
  async function restore(){setBusy(true);try{await api('backup-restore',{method:'POST',body:JSON.stringify({backup,previewHash:preview.previewHash})});await refresh();setPreview(null);setBackup(null);notify('备份已恢复，已有记录保留。');}catch(e){notify((e as Error).message);}finally{setBusy(false);}}
  return <Panel title="恢复工作台备份"><p className="wb-muted">先检查备份，确认后恢复。已有记录保留，凭证不导入；历史发布任务恢复为人工核对，避免触发重新发布。</p><label className="wb-field"><span>选择 JSON 备份文件</span><input type="file" accept=".json,application/json" disabled={busy} onChange={e=>{const file=e.target.files?.[0];if(file)void read(file);e.target.value='';}}/></label>{preview&&<div className="wb-stack"><h3>{name}</h3><div className="wb-actions">{Object.entries(preview.summary||{}).map(([k,v])=><Tag key={k}>{k}：{String(v)}</Tag>)}</div>{preview.issues?.map((issue:any,i:number)=><p className="wb-muted" key={i}>{issue.message}</p>)}<button className="primary" disabled={busy||!preview.canRestore} onClick={restore}>{busy?'正在恢复…':'确认恢复此备份'}</button></div>}</Panel>;
}
