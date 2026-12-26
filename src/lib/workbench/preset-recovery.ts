import {createHash} from 'node:crypto';
import {withTransaction} from '../db';
import {requireOwner} from './auth';
import {canonical} from './idempotency-canonical';
import {WorkbenchError} from './errors';
import type {Actor} from './types';

/** A point-in-time read, never proof an in-flight request cannot commit later. */
export async function reviewPresetCreate(actor:Actor,input:Record<string,unknown>){
  requireOwner(actor);const key=input.key,data=input.data;
  if(typeof key!=='string'||!/^[0-9a-f-]{36}$/i.test(key)||!data||typeof data!=='object'||Array.isArray(data)||Buffer.byteLength(JSON.stringify(data))>4096)throw new WorkbenchError(400,'待核对请求格式无效。','invalid_preset_review');
  const name=typeof (data as Record<string,unknown>).name==='string'?(data as Record<string,string>).name:'';
  const fingerprint=createHash('sha256').update(canonical({data,secretChanges:null})).digest('hex');
  return withTransaction(async client=>{
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const receipt=(await client.query<{fingerprint:string;result:{id?:unknown}}>('SELECT fingerprint,result FROM wb_idempotency WHERE actor_id=$1 AND operation=$2 AND key=$3',[actor.id,'records.create:formatPresets',key])).rows[0];
    const result=receipt?receipt.fingerprint===fingerprint?'matching':'conflict':'absent';
    const count=name&&name.length<=100?Number((await client.query<{count:string}>("SELECT COUNT(*)::text AS count FROM wb_records WHERE kind='formatPresets' AND deleted_at IS NULL AND data->>'name'=$1",[name])).rows[0].count):0;
    const matches=name&&name.length<=100?(await client.query<{id:string;revision:number;theme:string}>("SELECT id,revision,LEFT(COALESCE(data->>'theme',''),100) AS theme FROM wb_records WHERE kind='formatPresets' AND deleted_at IS NULL AND data->>'name'=$1 ORDER BY id LIMIT 20",[name])).rows:[];
    return {receipt:result,receiptId:result==='matching'&&typeof receipt?.result?.id==='string'?receipt.result.id:null,matchCount:count,matches};
  });
}
