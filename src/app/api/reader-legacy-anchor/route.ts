import {InvalidLegacyReaderAnchor,lookupLegacyReaderAnchor} from '@/lib/reader-legacy';
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
export const dynamic='force-dynamic';
export const runtime='nodejs';
export const GET=withLocalFreezeHttp(handleGET);
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
async function handleGET(req:Request){
  const params=new URL(req.url).searchParams;
  if([...params.keys()].some(key=>!['topic','date','id'].includes(key))||['topic','date','id'].some(key=>params.getAll(key).length!==1))return json({error:'旧链接定位参数无效。'},400);
  try{return json(await lookupLegacyReaderAnchor({topic:params.get('topic'),date:params.get('date'),id:params.get('id')}));}
  catch(error){return error instanceof InvalidLegacyReaderAnchor?json({error:error.message},400):json({error:'旧链接暂时无法定位，请稍后重试。'},503);}
}
