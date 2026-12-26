import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createRecord, getRecord, updateRecord } from './records';
import { requireOwner } from './auth';
import { WorkbenchError } from './errors';
import { isLegacyXObservationDueAt,legacyXActionOriginalMigrationNote,legacyXActionRecordIds,legacyXActionScheduleFields } from './task-calendar';
import type { Actor, RecordData, RecordKind } from './types';

export type LegacyRecord = { kind: RecordKind; data: RecordData; externalId: string };
type Row = Record<string, any>;
export type LegacyInput = { directory?: string; studioData?: Row; xData?: Row; actionOverrides?: Record<string, boolean> };
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const accountId = (id: string) => 'legacy-studio-account-' + id;
const platform = (value: string) => ({'公众号':'wechat','Twitter/X':'x','抖音':'douyin','小红书':'xiaohongshu','视频号':'weixin-video','快手':'kuaishou','微博':'weibo'}[value] || value);
function timestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = raw.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})(?::(\d{2}))? CST$/);
  return match ? `${match[1]}T${match[2]}:${match[3] || '00'}+08:00` : /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + 'T00:00:00+08:00' : null;
}
function array(value: unknown, name: string): Row[] {
  if (!Array.isArray(value) || value.some(v => !v || typeof v !== 'object' || Array.isArray(v))) throw new Error(`${name} 必须为对象数组`);
  return value;
}

/** Source defaults only seed missing rows. They never override owner edits or newer observations. */
export async function extractLegacyRecords(input: LegacyInput = {}): Promise<LegacyRecord[]> {
  const directory = input.directory || process.env.WORKBENCH_LEGACY_DIR || resolve(process.cwd(), 'data/legacy');
  const studio = input.studioData || JSON.parse(await readFile(resolve(directory, 'studio-public-seed.json'), 'utf8'));
  const x = input.xData || JSON.parse(await readFile(resolve(directory, 'x-workbench-data.json'), 'utf8'));
  const accounts = array(studio.accounts, 'accounts'), topics = array(studio.topics, 'topics'), snapshots = array(x.snapshots, 'snapshots');
  const sourceDate = x.meta?.lastUpdated || null;
  const records: LegacyRecord[] = [];
  const targetIds: Record<string,string> = {'抖音GTC':'dy_gtc','公众号':'gzh','小红书ShyNLoc':'xhs_shy','抖音ShyNLoc':'dy_shy','视频号':'video'};
  const activeIds = new Set(studio.calendarAccountIds || ['dy_gtc','gzh','xhs_shy','dy_shy','video']);
  for (const a of accounts) {
    if (typeof a.id !== 'string' || typeof a.name !== 'string' || typeof a.platform !== 'string') throw new Error('旧账号缺少 id、name 或 platform');
    records.push({kind:'accounts',externalId:accountId(a.id),data:{...a,platform:platform(a.platform),platformLabel:a.platform,
      origin:'legacy-studio',legacyId:a.id,source:'https://legacy.example.invalid/studio-works.html',sourceDate:null,
      metricsAsOf:null,rawFans:a.fans,calendarEnabled:activeIds.has(a.id),schedulingRule:studio.schedulingRules?.[a.id] || null,
      seedVersion:studio.provenance?.seedVersion || studio.seedVersion || null,timezone:'Asia/Shanghai',status:'unconnected',contentSource:a.source || '',legacyData:a,
      migrationNote:'公开默认配置；粉丝文本没有观测日期，不能作为当前指标。'}});
  }
  for (const t of topics) {
    if (typeof t.title !== 'string' || !t.title.trim()) throw new Error('旧选题缺少标题');
    const id = fingerprint([t.track,t.target,t.title,t.source]);
    records.push({kind:'topics',externalId:'legacy-studio-topic-'+id,data:{...t,title:t.title,origin:'legacy-studio',sourceDate:t.createdAt || null,
      legacyId:t.id || null,seedVersion:studio.provenance?.seedVersion || studio.seedVersion || null,
      angle:t.note || '',audience:'',priority:'normal',status:t.used?'completed':'pending',articleIds:[],
      accountIds:targetIds[t.target] ? [accountId(targetIds[t.target])] : [],
      evidenceGrade:t.ev,evidenceNote:t.evNote,requiresMaterials:t.sourceType==='case',
      source:t.source || '',migrationNote:t.sourceType==='case'?'待用户补充真实案例素材；此记录为历史选题模板。':'保留旧工作台信源及依据等级，未独立核验信源。'}});
  }
  if (!accounts.some(a=>a.id==='x')) throw new Error('X 快照需要关联旧工作台的 x 账号');
  for (const s of snapshots) {
    if (typeof s.id !== 'string') throw new Error('X 快照缺少 id');
    const metrics: Row = {};
    for (const key of ['followers','verifiedFollowers','periodPosts','originals','replies','topImpression','followerGrowth','replyRatio','htImpressions90d']) if (s[key] !== undefined) metrics[key]=s[key];
    records.push({kind:'metrics',externalId:'legacy-x-snapshot-'+s.id,data:{...s,accountId:accountId('x'),metrics,values:metrics,
      observedAt:timestamp(s.at),date:typeof s.at==='string'?s.at.slice(0,10):null,asOf:typeof s.at==='string'?s.at.slice(0,10):null,sourceDate:s.at || null,
      source:'https://legacy.example.invalid/x-workbench.html',origin:'legacy-x',historical:true,
      periodFrom:s.periodFrom || null,periodTo:s.periodTo || null,precisionNote:'HT、2K 等显示文本保持原精度；不同快照区间可能重叠，不能按日相加。'}});
  }
  records.push({kind:'analyses',externalId:'legacy-x-strategy-'+String(x.meta?.version || fingerprint(x.strategy)),data:{
    title:'X 运营策略与执行手册',accountId:accountId('x'),origin:'legacy-x',historical:true,sourceDate,
    strategy:x.strategy || {},playbook:x.playbook || {},period:x.period || {},studio:x.studio || {},ocr:x.ocr || {},
    topPosts:x.topPosts || [],delta:x.delta || {},updateLog:x.updateLog || [],source:'https://legacy.example.invalid/x-workbench.html',
    content:JSON.stringify({strategy:x.strategy,playbook:x.playbook,insights:x.period?.insights},null,2),body:JSON.stringify({strategy:x.strategy,playbook:x.playbook,insights:x.period?.insights},null,2)}});
  for (const action of array(x.week1Actions || [],'week1Actions')) {
    const done = input.actionOverrides?.[action.id] ?? action.done === true;
    records.push({kind:'tasks',externalId:'legacy-x-action-'+action.id,data:{title:action.text,accountId:accountId('x'),
      origin:'legacy-x',legacyId:action.id,sourceDate,historical:true,tag:action.tag || '',done,status:done?'completed':'pending',
      observedAt:timestamp(sourceDate),dueAt:null,source:'https://legacy.example.invalid/x-workbench.html',migrationNote:legacyXActionOriginalMigrationNote+' 原文件更新时间仅用于历史观测，未提供行动截止日期。'}});
  }
  return records;
}

export async function importLegacyRecords(actor: Actor, input: LegacyInput & { dryRun?: boolean } = {}) {
  if (actor.type !== 'owner') throw new Error('仅 Owner 可以执行旧工作台导入');
  const records = await extractLegacyRecords(input);
  const report = {created:0,skipped:0,counts:{} as Record<string,number>,items:[] as {id:string;kind:RecordKind;action:string}[]};
  for (const record of records) {
    report.counts[record.kind]=(report.counts[record.kind] || 0)+1;
    try {await getRecord(record.kind,record.externalId,actor);report.skipped++;report.items.push({id:record.externalId,kind:record.kind,action:'existing-preserved'});continue;}
    catch (error) {if ((error as {status?:number}).status !== 404) throw error;}
    if (!input.dryRun) await createRecord(record.kind,{...record.data,externalId:record.externalId},actor,{id:record.externalId,idempotencyKey:'legacy-import-'+fingerprint(record)});
    report.created++;report.items.push({id:record.externalId,kind:record.kind,action:input.dryRun?'would-create':'created'});
  }
  return report;
}

export type LegacyActionDateRepairReport={dryRun:boolean;scanned:number;found:number;eligible:number;wouldRepair:number;repaired:number;suspicious:number;skipped:number;missing:number;failed:number;items:Array<{id:string;action:string;reason:string;revision?:number;previousDueAt?:unknown}>;message:string};
/** Conservative, explicit repair of the original v1 import. Never edits revised Owner records. */
export async function repairLegacyActionDates(actor:Actor,input:{dryRun?:boolean}={}):Promise<LegacyActionDateRepairReport>{
  requireOwner(actor);
  if(input.dryRun!==undefined&&typeof input.dryRun!=='boolean')throw new WorkbenchError(400,'dryRun必须为布尔值。','invalid_data');
  const report:LegacyActionDateRepairReport={dryRun:input.dryRun!==false,scanned:0,found:0,eligible:0,wouldRepair:0,repaired:0,suspicious:0,skipped:0,missing:0,failed:0,items:[],message:''};
  for(const id of legacyXActionRecordIds){
    report.scanned++;let row:Awaited<ReturnType<typeof getRecord>>;
    try{row=await getRecord('tasks',id,actor);}catch(error){if(error instanceof WorkbenchError&&error.status===404){report.missing++;report.items.push({id,action:'missing',reason:'record-not-present'});continue;}throw error;}
    report.found++;const data=row.data,previousDueAt=data.dueAt;
    const item={id,revision:row.revision,previousDueAt};
    if(previousDueAt===undefined||previousDueAt===null||previousDueAt===''){report.skipped++;report.items.push({...item,action:'preserved',reason:'no-deadline-to-repair'});continue;}
    if(legacyXActionScheduleFields.some(field=>Object.prototype.hasOwnProperty.call(data,field))){report.skipped++;report.items.push({...item,action:'preserved',reason:'explicit-business-schedule-present'});continue;}
    const sourceTime=timestamp(data.sourceDate);
    if(!sourceTime){report.suspicious++;report.items.push({...item,action:'review-needed',reason:'source-observation-unverifiable'});continue;}
    if(previousDueAt!==sourceTime){report.skipped++;report.items.push({...item,action:'preserved',reason:'different-deadline-preserved'});continue;}
    if(!isLegacyXObservationDueAt(row)||Object.prototype.hasOwnProperty.call(data,'type')){report.suspicious++;report.items.push({...item,action:'review-needed',reason:'original-import-provenance-not-exact'});continue;}
    if(row.revision!==1){report.suspicious++;report.items.push({...item,action:'review-needed',reason:'edited-revision-preserved'});continue;}
    report.eligible++;
    if(report.dryRun){report.wouldRepair++;report.items.push({...item,action:'would-repair',reason:'source-observation-is-not-deadline'});continue;}
    try{
      const saved=await updateRecord('tasks',id,{dueAt:null,...(data.observedAt===undefined?{observedAt:sourceTime}:{}),migrationNote:legacyXActionOriginalMigrationNote+' 日期修正：原文件更新时间仅为历史观测时间，不是行动截止日期；错误迁入的dueAt已清空。',legacyDateCorrection:{version:1,reason:'source-observation-is-not-deadline',sourceDate:data.sourceDate,previousDueAt,correctedAt:new Date().toISOString()}},row.revision,actor);
      report.repaired++;report.items.push({...item,revision:saved.revision,action:'repaired',reason:'source-observation-is-not-deadline'});
    }catch(error){
      report.failed++;if(error instanceof WorkbenchError&&error.code==='revision_conflict'){report.suspicious++;report.items.push({...item,action:'preserved',reason:'concurrent-edit-preserved'});}else report.items.push({...item,action:'failed',reason:'record-update-failed'});
    }
  }
  report.message=(report.dryRun?'预览：可修正 '+report.wouldRepair+' 条':'已修正 '+report.repaired+' 条')+'；可疑待核对 '+report.suspicious+' 条；保留 '+report.skipped+' 条；缺失 '+report.missing+' 条'+(report.failed?'；写入失败 '+report.failed+' 条':'')+'。来源观测时间不会作为业务截止日期。';
  return report;
}
