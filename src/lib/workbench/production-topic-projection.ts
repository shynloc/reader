/** Pure/read-only projection of explicitly approved Reader topic changes.
 * This module never writes rows or advances a PostgreSQL sequence. In particular,
 * a sequence transition is not transactional and must be separately journaled
 * under a physical fence before any applier can use this result. */
import {createHash} from 'node:crypto';
import {READER_TOPIC_FIELDS,type ReaderMigrationPlan} from './private-migration-reader';
import type {SourceSnapshotColumn,SourceSnapshotQuery,SourceSnapshotSequence,SourceSnapshotTable,SourceSnapshotTableReceipt} from './source-snapshot';

const casts={text:'pg_catalog.text',int4:'pg_catalog.int4',int8:'pg_catalog.int8',bool:'pg_catalog.bool',jsonb:'pg_catalog.jsonb',date:'pg_catalog.date',timestamptz:'pg_catalog.timestamptz',float4:'pg_catalog.float4'} as const;
const sha=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export class ReaderTopicProjectionError extends Error{readonly code='reader_topic_projection_refused';constructor(){super('Reader topic transition could not be projected.');this.name='ReaderTopicProjectionError';}}
function check(value:unknown):asserts value{if(!value)throw new ReaderTopicProjectionError();}
export type TopicTransition={format:'reader-topic-transition/1';sourcePlanSha256:string;beforePublicSha256:string;afterPublicSha256:string;beforePublicRowsSha256:string;afterPublicRowsSha256:string;otherPublicTablesSha256:string;otherSequencesSha256:string;beforeTopicsSha256:string;afterTopicsSha256:string;sequenceBefore:{lastValue:string;isCalled:boolean};sequenceAfter:{lastValue:string;isCalled:boolean};sequenceChangeNonTransactional:boolean;mutations:Array<{slug:string;id:string;action:'insert'|'update';before:(string|null)[]|null;after:(string|null)[]}>};
function digestRows(table:SourceSnapshotTable,rows:readonly (readonly (string|null)[])[]){
 const sorted=[...rows].sort((a,b)=>{for(const name of table.primaryKey){const i=table.columns.findIndex(c=>c.name===name),type=table.columns[i]?.type;check(i>=0&&a[i]!==null&&b[i]!==null);const x=a[i]!,y=b[i]!;const comparison=type==='text'?Buffer.compare(Buffer.from(x),Buffer.from(y)):BigInt(x)<BigInt(y)?-1:BigInt(x)>BigInt(y)?1:0;if(comparison)return comparison;}return 0;});
 const hash=createHash('sha256');for(const row of sorted)hash.update(JSON.stringify(row)+'\n');return hash.digest('hex');
}
async function canonicalCell(tx:SourceSnapshotQuery,column:SourceSnapshotColumn,value:string|null){
 if(value===null){check(column.nullable);return null;}check(typeof value==='string'&&Object.hasOwn(casts,column.type));
 const cast=casts[column.type as keyof typeof casts];const [row]=(await tx.query('SELECT $1::'+cast+'::text AS value',[value])).rows;check(typeof row?.value==='string');return row.value as string;
}
/** Uses only fields from the reviewed 3-way plan and the fixed target catalog.
 * Returns the exact prospective row bytes and the sequence transition for Owner
 * review; the caller must sign before/after hashes and journal any sequence change. */
export async function projectReaderTopicTransition(options:{tx:SourceSnapshotQuery;reader:ReaderMigrationPlan;table:SourceSnapshotTable;rows:readonly (readonly (string|null)[])[];publicReceipts:readonly SourceSnapshotTableReceipt[];sequences:readonly SourceSnapshotSequence[]}):Promise<{transition:TopicTransition;rows:(string|null)[][];sequences:SourceSnapshotSequence[]}>{
 const {tx,reader,table}=options;check(reader.canApply&&table.name==='topics'&&table.primaryKey.length===1&&table.primaryKey[0]==='id');
 const index=new Map(table.columns.map((column,i)=>[column.name,i]));check(index.size===table.columns.length&&['id','slug',...READER_TOPIC_FIELDS].every(key=>index.has(key)));
 const idIndex=index.get('id')!,slugIndex=index.get('slug')!,rows=options.rows.map(row=>{check(row.length===table.columns.length);return [...row];}),bySlug=new Map<string,(string|null)[]>(),used=new Set<string>();let max=0n;
 for(const row of rows){const id=row[idIndex],slug=row[slugIndex];check(typeof id==='string'&&/^[1-9]\d*$/.test(id)&&BigInt(id)<=2147483647n&&typeof slug==='string'&&!bySlug.has(slug)&&!used.has(id));max=BigInt(id)>max?BigInt(id):max;used.add(id);bySlug.set(slug,row);}
 const seq=options.sequences.find(item=>item.name==='topics_id_seq');check(seq&&seq.increment==='1'&&seq.cycle===false&&typeof seq.lastValue==='string'&&/^[1-9]\d*$/.test(seq.lastValue)&&typeof seq.isCalled==='boolean');
 let next=max>BigInt(seq.lastValue)?max:BigInt(seq.lastValue);const mutations:TopicTransition['mutations']=[];
 for(const topic of reader.topics){
  if(topic.action==='retain-target')continue;check(topic.action==='merge-proposed'||topic.action==='create-proposed');const existing=bySlug.get(topic.slug);
  check(topic.action==='merge-proposed'?!!existing&&topic.targetId===existing[idIndex]&&!topic.needsAllocation:!existing&&topic.targetId===null&&topic.needsAllocation);
  let row:(string|null)[];let before:(string|null)[]|null=null;
  if(existing){before=[...existing];row=[...existing];}else{next+=1n;check(next<=2147483647n);row=table.columns.map(()=>null);row[idIndex]=String(next);row[slugIndex]=topic.slug;}
  const fields=new Map(topic.fields.map(item=>[item.field,item]));check(fields.size===READER_TOPIC_FIELDS.length);
  for(const name of READER_TOPIC_FIELDS){const field=fields.get(name),column=table.columns[index.get(name)!];check(field&&field.desired.known);row[index.get(name)!]=await canonicalCell(tx,column,field.desired.value);}
  for(let i=0;i<table.columns.length;i++)if(!table.columns[i].nullable)check(row[i]!==null);
  const id=row[idIndex]!;if(existing){const rowIndex=rows.indexOf(existing);check(rowIndex>=0);rows[rowIndex]=row;}else{check(!used.has(id));rows.push(row);used.add(id);}
  mutations.push({slug:topic.slug,id,action:existing?'update':'insert',before,after:[...row]});
 }
 const publicOrder=['topics','digests','digest_items','generation_runs','page_views','page_dwells'],receipts=publicOrder.map(name=>{const values=options.publicReceipts.filter(item=>item.name===name);check(values.length===1);return {...values[0]};}),beforeTopics=receipts[0].dataSha256;check(beforeTopics===digestRows(table,options.rows));
 const beforePublicSha256=sha({tables:receipts,sequences:options.sequences}),beforePublicRowsSha256=sha({tables:receipts}),afterTopics=digestRows(table,rows);receipts[0]={...receipts[0],rowCount:rows.length,dataSha256:afterTopics};
 const sequenceAfter=mutations.some(item=>item.action==='insert')?{lastValue:String(next),isCalled:true}:{lastValue:seq.lastValue,isCalled:seq.isCalled};
 const sequences=options.sequences.map(item=>item.name==='topics_id_seq'?{...item,...sequenceAfter}:{...item});
 const transition:TopicTransition={format:'reader-topic-transition/1',sourcePlanSha256:reader.planSha256,beforePublicSha256,afterPublicSha256:sha({tables:receipts,sequences}),beforePublicRowsSha256,afterPublicRowsSha256:sha({tables:receipts}),otherPublicTablesSha256:sha({tables:receipts.slice(1)}),otherSequencesSha256:sha({sequences:options.sequences.filter(item=>item.name!=='topics_id_seq')}),beforeTopicsSha256:beforeTopics,afterTopicsSha256:afterTopics,sequenceBefore:{lastValue:seq.lastValue,isCalled:seq.isCalled},sequenceAfter,sequenceChangeNonTransactional:sequenceAfter.lastValue!==seq.lastValue||sequenceAfter.isCalled!==seq.isCalled,mutations};
 return {transition,rows,sequences};
}
