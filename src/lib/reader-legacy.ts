import {query} from './db';
import {isValidDate} from './dates';
import {numericReaderItemId,type LegacyReaderAnchorResult} from './reader-links';

const READER_SOURCE='https://reader.jintao.co.uk';
export class InvalidLegacyReaderAnchor extends Error{}
/** Public read-only lookup. Never initializes workbench schema or returns workbench IDs/configuration. */
export async function lookupLegacyReaderAnchor(input:{topic:unknown;date:unknown;id:unknown}):Promise<LegacyReaderAnchorResult>{
  const {topic,date,id}=input,legacyId=numericReaderItemId(id);
  if(typeof topic!=='string'||!/^[a-z0-9][a-z0-9_-]{0,79}$/.test(topic)||typeof date!=='string'||!isValidDate(date)||legacyId===null)throw new InvalidLegacyReaderAnchor('旧链接的主题、日期或条目编号无效。');
  try{
    const result=await query<{item_id:number|null}>(`
      SELECT CASE WHEN m.topic_slug=$2 AND m.digest_date=$3::date
                        AND t.slug=$2 AND d.digest_date=$3::date AND d.status='ready'
                  THEN i.id ELSE NULL END AS item_id
      FROM wb_reader_item_map m
      LEFT JOIN digest_items i ON i.id=m.local_item_id
      LEFT JOIN digests d ON d.id=i.digest_id
      LEFT JOIN topics t ON t.id=d.topic_id
      WHERE m.source_id=$1 AND m.legacy_item_id=$4
      LIMIT 1`,[READER_SOURCE,topic,date,String(legacyId)]);
    // A known mapping outside this public edition is unavailable, never a same-number fallback.
    if(!result.rows.length)return {status:'unmapped'};
    const itemId=result.rows[0].item_id;return itemId!==null&&numericReaderItemId(String(itemId))!==null?{status:'mapped',itemId}:{status:'unavailable'};
  }catch(error){if((error as {code?:string}).code==='42P01')return {status:'unmapped'};throw error;}
}
