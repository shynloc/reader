import {databaseReady} from '@/lib/readiness';
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';

export const dynamic = "force-dynamic";
export const GET=withLocalFreezeHttp(handleGET);

async function handleGET() {
  return await databaseReady()
    ?Response.json({ok:true},{headers:{'Cache-Control':'no-store'}})
    :Response.json({ok:false,error:'数据库或必要迁移尚未就绪。'},{status:503,headers:{'Cache-Control':'no-store'}});
}
