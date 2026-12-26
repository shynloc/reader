import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {withTransaction} from '../db';
import {convert} from '../vendor/x-editor/convert';
import {requireOwner} from './auth';
import {canonical} from './idempotency-canonical';
import {publicationPlatform} from './publication-platform';
import {WorkbenchError} from './errors';
import {getRecord} from './records';
import {validateXRender} from './x-render-server';
import type {Actor,RecordData,WBRecord} from './types';

const hash=(value:string)=>createHash('sha256').update(value,'utf8').digest('hex');
export const xRenderReviewDigest=(value:unknown)=>hash(canonical(value??null));
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const input=z.object({variantId:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/),revision:z.number().int().min(1),bodySha256:digest,xRenderSha256:digest,confirmed:z.literal(true),note:z.string().max(2000).optional()}).strict();
const object=(v:unknown):v is RecordData=>!!v&&typeof v==='object'&&!Array.isArray(v);
const REVIEW='explicit-owner-x-render-review/1';
export const hasXRenderImportReview=(record:{data:RecordData})=>object(record.data.editorImport)&&record.data.editorImport.derivedReviewRequired===true;
export const needsXRenderReview=(record:{data:RecordData})=>publicationPlatform(record.data.platform)==='x_article'&&(hasXRenderImportReview(record)||convert(typeof record.data.body==='string'?record.data.body:'').nodes.some(node=>node.kind==='render'));

/** Verify server-generated proof against the exact saved revision and bytes. */
export function assertXRenderImportReview(record:{id:string;revision:number;data:RecordData}):void{
  if(!needsXRenderReview(record))return;
  const source=record.data.editorImport,review=record.data.xRenderReview,body=typeof record.data.body==='string'?record.data.body:'';
  if(hasXRenderImportReview(record)&&(!object(source)||source.requiresMaterials!==false)||!object(review)||review.verification!==REVIEW||review.recordId!==record.id||review.acknowledgmentRecordRevision!==record.revision||review.reviewedRecordRevision!==record.revision-1||review.bodySha256!==hash(body)||review.xRenderSha256!==xRenderReviewDigest(record.data.xRender))throw new WorkbenchError(409,'当前 X 派生图片尚未由所有者核对，请在创作中心复核当前稿件。','x_render_review_required');
}

/** Owner-only, explicit confirmation. The transaction locks and rechecks the
 * same revision after assets are verified; a concurrent edit cannot inherit it. */
export async function reviewXRenderImport(actor:Actor,value:unknown):Promise<WBRecord>{
  requireOwner(actor);const parsed=input.safeParse(value);if(!parsed.success)throw new WorkbenchError(400,'派生图片复核参数无效。','invalid_x_render_review');
  const request=parsed.data,record=await getRecord('variants',request.variantId,actor);
  const body=typeof record.data.body==='string'?record.data.body:'';
  if(record.revision!==request.revision)throw new WorkbenchError(409,'稿件已变化，请重新核对。','revision_conflict');
  if(!needsXRenderReview(record))throw new WorkbenchError(409,'当前稿件没有待核对的 X 派生图片。','x_render_review_not_pending');
  if(hash(body)!==request.bodySha256||xRenderReviewDigest(record.data.xRender)!==request.xRenderSha256)throw new WorkbenchError(409,'正文或派生图片已变化，请重新核对。','x_render_review_changed');
  await validateXRender(body,record.data.xRender);
  return withTransaction(async client=>{
    const row=(await client.query<{id:string;kind:string;revision:number;data:RecordData;created_at:Date|string;updated_at:Date|string}>('SELECT id,kind,revision,data,created_at,updated_at FROM wb_records WHERE id=$1 AND kind=$2 AND deleted_at IS NULL FOR UPDATE',[record.id,'variants'])).rows[0];
    if(!row||row.revision!==request.revision)throw new WorkbenchError(409,'稿件已变化，请重新核对。','revision_conflict');
    const current=row.data.editorImport,currentBody=typeof row.data.body==='string'?row.data.body:'';
    if(!needsXRenderReview(row)||hash(currentBody)!==request.bodySha256||xRenderReviewDigest(row.data.xRender)!==request.xRenderSha256)throw new WorkbenchError(409,'正文或派生图片已变化，请重新核对。','x_render_review_changed');
    const now=new Date().toISOString(),review={verification:REVIEW,recordId:row.id,reviewedRecordRevision:row.revision,acknowledgmentRecordRevision:row.revision+1,bodySha256:request.bodySha256,xRenderSha256:request.xRenderSha256,ownerId:actor.id,reviewedAt:now,note:request.note?.trim()||'',automaticCompletenessCheck:false};
    const data={...row.data,xRenderReview:review,...(hasXRenderImportReview(row)&&object(current)?{editorImport:{...current,requiresMaterials:false,materialsReview:review}}:{})};
    const updated=await client.query<{updated_at:Date|string}>('UPDATE wb_records SET data=$3::jsonb,revision=revision+1,updated_at=NOW() WHERE id=$1 AND revision=$2 RETURNING updated_at',[row.id,row.revision,JSON.stringify(data)]);
    if(!updated.rows.length)throw new WorkbenchError(409,'稿件已变化，请重新核对。','revision_conflict');
    await client.query('INSERT INTO wb_record_versions(record_id,revision,data,actor_id) VALUES($1,$2,$3::jsonb,$4)',[row.id,row.revision+1,JSON.stringify(data),actor.id]);
    await client.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),actor.id,actor.type,actor.name,'x_render.reviewed','variants',row.id,JSON.stringify({revision:row.revision+1,bodySha256:request.bodySha256,xRenderSha256:request.xRenderSha256})]);
    const stamp=(date:Date|string)=>date instanceof Date?date.toISOString():date;
    return {id:row.id,kind:'variants',data,revision:row.revision+1,createdAt:stamp(row.created_at),updatedAt:stamp(updated.rows[0].updated_at),secretsConfigured:record.secretsConfigured||[]};
  });
}
