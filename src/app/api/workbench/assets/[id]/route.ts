import {requireActor} from '@/lib/workbench/auth';
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {errorResponse,WorkbenchError} from '@/lib/workbench/errors';
import {archiveAsset,readAsset} from '@/lib/workbench/assets';
export const runtime='nodejs';
export const dynamic='force-dynamic';
type Context={params:Promise<{id:string}>};
export const GET=withLocalFreezeHttp(handleGET);
export const DELETE=withLocalFreezeHttp(handleDELETE);
async function handleGET(req:Request,context:Context){try{
  const actor=await requireActor(req),expected=req.headers.get('x-workbench-expected-owner');
  if(expected!==null&&(actor.type!=='owner'||actor.id!==expected))throw new WorkbenchError(409,'当前登录身份已变化，请重新登录后核验素材。','expected_owner_mismatch');
  const {id}=await context.params,asset=await readAsset(id,actor);
  return new Response(new Uint8Array(asset.buffer),{headers:{'Content-Type':asset.mime,'Content-Length':String(asset.size),'Cache-Control':'private, no-store','Pragma':'no-cache',
    'Vary':'Cookie, Authorization','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin',
    'Content-Security-Policy':"default-src 'none'; sandbox",'Content-Disposition':"inline; filename=\"image\"; filename*=UTF-8''"+encodeURIComponent(asset.name).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase())}});
}catch(error){return errorResponse(error);}}
async function handleDELETE(req:Request,context:Context){try{
  const actor=await requireActor(req),{id}=await context.params,revision=Number(new URL(req.url).searchParams.get('revision'));
  await archiveAsset(id,revision,actor);return Response.json({ok:true,message:'素材已移出库，原文件保留供已有稿件引用。'},{headers:{'Cache-Control':'private, no-store'}});
}catch(error){return errorResponse(error);}}
