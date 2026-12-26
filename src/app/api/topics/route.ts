import { listTopics } from "@/lib/data";
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {getReadingCollectionPlan} from '@/lib/workbench/collection-plan';
import {errorResponse,WorkbenchError} from '@/lib/workbench/errors';

export const dynamic = "force-dynamic";
export const GET=withLocalFreezeHttp(handleGET);

async function handleGET(req:Request) {
  if(new URL(req.url).searchParams.get('collectionDue')==='1'){
    try{
      const url=new URL(req.url),force=url.searchParams.get('force');if(force!==null&&!['0','1'].includes(force))throw new WorkbenchError(400,'强制计划必须明确使用 force=1；它本身不触发采集。','invalid_collection_force');
      const plan=await getReadingCollectionPlan({date:url.searchParams.get('date')||undefined,force:force==='1',topic:url.searchParams.get('topic')||undefined});
      return Response.json({date:plan.date,timezone:plan.timezone,force:plan.force,topics:plan.topics.filter(topic=>topic.eligible),plan:plan.topics},{headers:{'Cache-Control':'no-store'}});
    }catch(error){return errorResponse(error);}
  }
  const topics = await listTopics(true);
  return Response.json({ topics });
}
