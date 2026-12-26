import {requireActor} from '@/lib/workbench/auth';
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {errorResponse,WorkbenchError} from '@/lib/workbench/errors';
import {listAssets,storeUploadedAsset} from '@/lib/workbench/assets';
export const runtime='nodejs';
export const dynamic='force-dynamic';
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store','Vary':'Cookie, Authorization'}});
async function handleGET(req:Request){try{const actor=await requireActor(req);return json({items:await listAssets(actor)});}catch(error){return errorResponse(error);}}
async function handlePOST(req:Request){try{const actor=await requireActor(req),expected=req.headers.get('x-workbench-expected-owner');if(expected!==null&&(actor.type!=='owner'||actor.id!==expected))throw new WorkbenchError(409,'当前登录身份已变化，请重新登录后上传素材。','expected_owner_mismatch');return json({item:await storeUploadedAsset(req,actor)},201);}catch(error){return errorResponse(error);}}
export const GET=withLocalFreezeHttp(handleGET);
export const POST=withLocalFreezeHttp(handlePOST);
