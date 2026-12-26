export class WorkbenchError extends Error {
  constructor(public status: number, message: string, public code = 'workbench_error', public details?: unknown) { super(message); }
}
export function errorResponse(error: unknown): Response {
  if (error instanceof WorkbenchError) return Response.json({error: error.message, code: error.code, ...(error.details ? {details:error.details}: {})}, {status:error.status,headers:{'Cache-Control':'no-store'}});
  // Database and remote exception strings may contain credentials; do not serialize them.
  return Response.json({error:'服务暂时不可用，请重试或检查服务配置。',code:'internal_error'}, {status:500,headers:{'Cache-Control':'no-store'}});
}
export async function readJson(req: Request,maxBytes=2_000_000): Promise<Record<string, unknown>> {
  const declared=Number(req.headers.get('content-length') || 0);
  if(declared>maxBytes){void req.body?.cancel().catch(()=>{});throw new WorkbenchError(413,'请求内容过大。','body_too_large');}
  let raw:string;
  try {
    const reader=req.body?.getReader();const chunks:Uint8Array[]=[];let size=0;
    if(reader){try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maxBytes){void reader.cancel().catch(()=>{});throw new WorkbenchError(413,'请求内容过大。','body_too_large');}chunks.push(value);}}finally{reader.releaseLock();}}
    raw=Buffer.concat(chunks).toString('utf8');
  } catch(error) { if(error instanceof WorkbenchError)throw error;throw new WorkbenchError(400,'无法读取请求。','invalid_body'); }
  try { const body=JSON.parse(raw);if(!body||Array.isArray(body)||typeof body!=='object')throw 0;return body; }
  catch { throw new WorkbenchError(400,'请求必须是 JSON 对象。','invalid_json'); }
}
