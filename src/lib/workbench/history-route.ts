export type HistoryPosition={url:string;state:Record<string,unknown>;index:number};
type PopPosition={url:string;state:Record<string,unknown>;index:number|null};
type Options={initial:HistoryPosition;go:(delta:number)=>void;replace:(state:Record<string,unknown>,url:string)=>void;guard:()=>Promise<void>;commit:(position:HistoryPosition)=>void;onError:(error:unknown)=>void};
type Pending={target:HistoryPosition;fallback:boolean;phase:'restoring'|'guarding'|'committing';atCurrent:boolean;guardRunning:boolean;version:number;hasError:boolean;error?:unknown};
const copy=(position:HistoryPosition):HistoryPosition=>({...position,state:{...position.state}});

/** Keep the visible route in place until a real history restoration and a successful save. */
export function createGuardedHistory(options:Options){
 let current=copy(options.initial),pending:Pending|undefined;
 function fail(job:Pending,error:unknown){
  if(pending!==job)return;job.hasError=true;job.error=error;
  if(!job.atCurrent)return;
  pending=undefined;options.onError(error);
 }
 function commit(job:Pending){
  if(pending!==job)return;
  current=copy(job.target);pending=undefined;options.commit(copy(current));
 }
 function advance(job:Pending){
  if(pending!==job||!job.atCurrent||job.guardRunning)return;
  if(job.hasError){fail(job,job.error);return;}
  job.phase='guarding';job.guardRunning=true;const version=job.version;
  Promise.resolve().then(()=>options.guard()).then(()=>{
   if(pending!==job)return;job.guardRunning=false;
   if(job.version!==version||!job.atCurrent){advance(job);return;}
   if(job.fallback){options.replace(job.target.state,job.target.url);commit(job);return;}
   job.phase='committing';options.go(job.target.index-current.index);
  },error=>{if(pending!==job)return;job.guardRunning=false;fail(job,error);}).catch(error=>{
   if(pending===job){try{options.replace(current.state,current.url);job.atCurrent=true;}catch{}fail(job,error);}else options.onError(error);
  });
 }
 function restore(job:Pending,position:PopPosition){
  job.phase='restoring';job.version++;
  if(position.index===null){
   // An unknown entry cannot establish a numeric distance back to the original one.
   options.replace(current.state,current.url);job.atCurrent=true;
   fail(job,new Error('浏览器历史位置已变化，当前页面已保留，请重新选择目的地。'));return;
  }
  job.atCurrent=position.index===current.index;
  if(job.atCurrent){if(position.url!==current.url)options.replace(current.state,current.url);advance(job);}
  else options.go(current.index-position.index);
 }
 return {
  handlePop(position:PopPosition){
   try{
    if(!pending){
     if(position.index===current.index&&position.url===current.url)return;
     const fallback=position.index===null||position.index===current.index;
     const job:Pending={target:{url:position.url,state:{...position.state,...(position.index===null?{readerWorkbenchIndex:current.index}:{})},index:position.index??current.index},fallback,phase:'restoring',atCurrent:fallback,guardRunning:false,version:0,hasError:false};pending=job;
     if(fallback){options.replace(current.state,current.url);advance(job);}else options.go(current.index-position.index!);
     return;
    }
    const job=pending;
    if(job.phase==='committing'&&position.index===job.target.index){
     if(position.url!==job.target.url)options.replace(job.target.state,job.target.url);commit(job);return;
    }
    if(job.phase==='committing'&&position.index===current.index){if(position.url!==current.url)options.replace(current.state,current.url);return;}
    if(position.index===current.index){
     job.atCurrent=true;if(position.url!==current.url)options.replace(current.state,current.url);advance(job);return;
    }
    restore(job,position);
   }catch(error){
    const job=pending;if(job){try{options.replace(current.state,current.url);job.atCurrent=true;}catch{}fail(job,error);}else options.onError(error);
   }
  },
  get current(){return copy(current);},
  // Normal push navigation must not steal an outstanding browser Back/Forward destination.
  setCurrent(position:HistoryPosition){if(!pending)current=copy(position);},
  get pending(){return !!pending;},
 };
}
