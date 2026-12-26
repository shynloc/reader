import {requireActor} from '@/lib/workbench/auth';
import {withLocalFreezeHttp} from '@/lib/workbench/freeze-http';
import {readJson,errorResponse} from '@/lib/workbench/errors';
import {previewEditorExport,exportEditorBundle} from '@/lib/workbench/portable-editor';
import type {PortableExportRequest} from '@/lib/workbench/portable-editor-shared';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export const POST=withLocalFreezeHttp(handlePOST);
async function handlePOST(request:Request){
  try{
    const actor=await requireActor(request),body=await readJson(request,4096) as PortableExportRequest;
    if(new URL(request.url).searchParams.get('preview')==='1')return Response.json(await previewEditorExport(actor,body),{headers:{'Cache-Control':'private, no-store','Vary':'Cookie, Authorization'}});
    const result=await exportEditorBundle(actor,body);
    return new Response(new Uint8Array(result.bytes),{headers:{'Content-Type':'application/zip','Content-Disposition':"attachment; filename=reader-export.zip; filename*=UTF-8''"+encodeURIComponent(result.fileName),'Cache-Control':'private, no-store','Vary':'Cookie, Authorization','X-Content-Type-Options':'nosniff'}});
  }catch(error){return errorResponse(error);}
}
