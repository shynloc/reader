import {AsyncResource} from 'node:async_hooks';
import {runLocalFreezeOperation,isLocalFreezeUnavailable} from './freeze-integration';
import type {FreezeLeaseKind} from './freeze-runtime';

export type LocalFreezeHttpOptions={mcp?:boolean};
export type LocalFreezeOperationRunner=<T>(kind:FreezeLeaseKind,operation:()=>T|Promise<T>)=>Promise<T>;
export type LocalFreezeAdapterDependencies={runOperation:LocalFreezeOperationRunner;isUnavailable:(error:unknown)=>boolean};
type HttpHandler<Args extends unknown[]>=(...args:Args)=>Response|Promise<Response>;
function deferred<T>(){let resolve!:(value:T|PromiseLike<T>)=>void,reject!:(reason:unknown)=>void;let settled=false;const promise=new Promise<T>((yes,no)=>{resolve=value=>{if(!settled){settled=true;yes(value);}};reject=reason=>{if(!settled){settled=true;no(reason);}};});return {promise,resolve,reject};}
function unavailableResponse(mcp:boolean){
  const message='工作台数据源正在维护，暂时无法处理请求。';
  return Response.json(mcp?{jsonrpc:'2.0',id:null,error:{code:-32000,message,data:{code:'workspace_frozen'}}}:{error:message,code:'workspace_frozen'},{status:503,headers:{'Cache-Control':'no-store'}});
}

/** A proxy with one-chunk backpressure. Its lifetime ends after the underlying stream's
 * cancellation/cleanup settles, rather than when the handler returns its Response. */
async function retainResponse(response:Response,signal:AbortSignal|undefined):Promise<{response:Response;done:Promise<void>}>{
  if(!response.body)return {response,done:Promise.resolve()};
  const reader=response.body.getReader(),done=deferred<void>(),scope=new AsyncResource('reader-freeze-http-response');
  let controller:ReadableStreamDefaultController<Uint8Array>,ending:Promise<void>|undefined,terminated=false,consumerCancelled=false;
  const inScope=<T>(operation:()=>T)=>scope.runInAsyncScope(operation);
  function finish(mode:'eof'|'error'|'cancel'|'abort',reason?:unknown):Promise<void>{
    if(ending)return ending;terminated=true;
    ending=Promise.resolve().then(async()=>{
      let cleanupError:unknown,cleanupFailed=false;
      if(mode!=='eof'){try{await reader.cancel(reason);}catch(error){cleanupFailed=true;cleanupError=error;}}
      try{reader.releaseLock();}catch(error){cleanupFailed=true;cleanupError=error;}
      signal?.removeEventListener('abort',abort);
      try{if(!consumerCancelled){if(mode==='eof'&&!cleanupFailed)controller.close();else controller.error(mode==='error'||mode==='abort'?reason:cleanupError);}}finally{scope.emitDestroy();done.resolve();}
      if(cleanupFailed)throw cleanupError;
    });return ending;
  }
  const abort=()=>{void inScope(()=>finish('abort',new DOMException('The request was aborted.','AbortError'))).catch(()=>{});};
  const body=new ReadableStream<Uint8Array>({
    start(value){controller=value;},
    pull(value){return inScope(async()=>{
      if(terminated){await ending;return;}
      try{const part=await reader.read();if(terminated){await ending;return;}if(part.done){await finish('eof');return;}value.enqueue(part.value);}
      catch(error){if(!terminated)await finish('error',error);else await ending;}
    });},
    cancel(reason){consumerCancelled=true;return inScope(()=>finish('cancel',reason));},
  });
  let result:Response;try{result=new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});}catch(error){consumerCancelled=true;await inScope(()=>finish('cancel',error)).catch(()=>{});throw error;}
  signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  return {response:result,done:done.promise};
}

/** Trusted capability injection is solely for isolated fixtures; the default exports below
 * bind the process's shared integration. Neither adapter reads environment or opens a DB. */
export function createLocalFreezeAdapters(dependencies:LocalFreezeAdapterDependencies){
  if(typeof dependencies?.runOperation!=='function'||typeof dependencies.isUnavailable!=='function')throw new TypeError('Invalid local freeze adapter capabilities.');
  function withLocalFreezeHttp<Args extends unknown[]>(handler:HttpHandler<Args>,options:LocalFreezeHttpOptions={}):(...args:Args)=>Promise<Response>{
    return async(...args:Args)=>{
      const ready=deferred<Response>();let admitted=false;
      try{
        // The runner promise deliberately outlives responseReady. Keeping it pending retains
        // the HTTP lease while Next/the client consumes or cancels the returned body.
        const lifetime=dependencies.runOperation('http',async()=>{
          admitted=true;const request=args[0] instanceof Request?args[0]:undefined,original=await handler(...args),retained=await retainResponse(original,request?.signal);ready.resolve(retained.response);await retained.done;
        });void lifetime.catch(error=>ready.reject(error));
      }catch(error){ready.reject(error);}
      try{return await ready.promise;}catch(error){if(!admitted&&dependencies.isUnavailable(error))return unavailableResponse(options.mcp===true);throw error;}
    };
  }
  function withLocalFreezeLoader<Args extends unknown[],Result,Fallback>(loader:(...args:Args)=>Result|Promise<Result>,maintenanceFallback:(...args:Args)=>Fallback|Promise<Fallback>):(...args:Args)=>Promise<Result|Fallback>{
    return async(...args)=>{try{return await dependencies.runOperation('loader',()=>loader(...args));}catch(error){if(dependencies.isUnavailable(error))return maintenanceFallback(...args);throw error;}};
  }
  return {withLocalFreezeHttp,withLocalFreezeLoader};
}
const adapters=createLocalFreezeAdapters({runOperation:runLocalFreezeOperation,isUnavailable:isLocalFreezeUnavailable});
export const withLocalFreezeHttp=adapters.withLocalFreezeHttp;
export const withLocalFreezeLoader=adapters.withLocalFreezeLoader;
