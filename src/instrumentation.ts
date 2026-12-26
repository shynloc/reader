export async function register(){
  if(process.env.NEXT_RUNTIME==='nodejs'&&process.env.NODE_ENV!=='test'&&!process.env.NEXT_PHASE?.includes('build')){
    const {adoptLocalFreezeTracking,isLocalFreezeUnavailable}=await import('./lib/workbench/freeze-integration');
    try{await adoptLocalFreezeTracking();}catch(error){if(isLocalFreezeUnavailable(error))return;throw error;}
    const {startWorkbenchWorker}=await import('./lib/workbench/worker');
    startWorkbenchWorker();
  }
}
