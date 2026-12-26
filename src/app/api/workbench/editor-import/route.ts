import {requireActor,requireOwner} from '@/lib/workbench/auth';
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {errorResponse} from '@/lib/workbench/errors';
import {readEditorImportFile,importEditorBundle} from '@/lib/workbench/import-editors';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const POST=withLocalFreezeHttp(handlePOST);
async function handlePOST(request:Request){
 try{const actor=await requireActor(request);requireOwner(actor);const url=new URL(request.url),file=await readEditorImportFile(request);return Response.json(await importEditorBundle(actor,file,{dryRun:url.searchParams.get('dryRun')==='1',fingerprint:url.searchParams.get('fingerprint')||undefined}),{headers:{'Cache-Control':'no-store'}});}
 catch(error){return errorResponse(error);}
}
