import {assertWriteOrigin,requireActor,requireOwner} from '@/lib/workbench/auth';
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {errorResponse,readJson,WorkbenchError} from '@/lib/workbench/errors';
import {createSourceSnapshotArtifact,listSourceSnapshotArtifacts,openSourceSnapshotArtifact} from '@/lib/workbench/source-snapshot-control';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const POST=withLocalFreezeHttp(handlePOST);
export const GET=withLocalFreezeHttp(handleGET);
const headers={'Cache-Control':'private, no-store','Pragma':'no-cache','Vary':'Cookie, Authorization','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
function requireCredentialPresence(req:Request){
  const authorization=req.headers.get('authorization')||'',cookie=(req.headers.get('cookie')||'').split(';').find(value=>value.trim().startsWith('reader_wb_session='));
  if(!(authorization.startsWith('Bearer ')&&authorization.slice(7).trim())&&!cookie?.trim().slice('reader_wb_session='.length).trim())throw new WorkbenchError(401,'请先登录。','unauthorized');
}
async function handlePOST(req:Request){try{
  requireCredentialPresence(req);const actor=await requireActor(req);requireOwner(actor);assertWriteOrigin(req);
  if(new URL(req.url).search||req.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json'||(req.headers.has('content-encoding')&&req.headers.get('content-encoding')!=='identity'))throw new WorkbenchError(400,'快照请求只能提交空JSON对象。','invalid_snapshot_request');
  const body=await readJson(req,1024);if(Object.keys(body).length)throw new WorkbenchError(400,'快照请求不能指定路径、密钥或数据库选项。','invalid_snapshot_request');
  return Response.json({item:await createSourceSnapshotArtifact(actor,{signal:req.signal})},{status:201,headers});
}catch(error){return errorResponse(error);}}
async function handleGET(req:Request){try{
  requireCredentialPresence(req);const actor=await requireActor(req);requireOwner(actor);const params=new URL(req.url).searchParams;
  if([...params.keys()].some(key=>key!=='id')||params.getAll('id').length>1)throw new WorkbenchError(400,'无效快照请求。','invalid_snapshot_request');
  if(!params.has('id'))return Response.json({items:await listSourceSnapshotArtifacts(actor)},{headers});
  const result=await openSourceSnapshotArtifact(actor,params.get('id')||'',{signal:req.signal});
  return new Response(result.body,{headers:{...headers,'Content-Type':'application/octet-stream','Content-Length':String(result.summary.archive.bytes),'Content-Disposition':'attachment; filename="reader-private-snapshot-'+result.summary.id+'.rwbs"','Cross-Origin-Resource-Policy':'same-origin'}});
}catch(error){return errorResponse(error);}}
