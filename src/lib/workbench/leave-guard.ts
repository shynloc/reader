export type LeaveGuard=()=>void|Promise<void>;

/** One registered editor owns the current leave check; the first pending destination wins. */
export function createLeaveGuardCoordinator(){
  type Registration={guard:LeaveGuard};
  let registration:Registration|undefined,revision=0,inFlight:Promise<void>|undefined;
  const changed=()=>new Error('创作页面状态已变化，请重新确认保存后再离开。');
  return {
    register(guard:LeaveGuard){
      const owned={guard};registration=owned;revision++;
      return ()=>{if(registration===owned){registration=undefined;revision++;}};
    },
    run(action:()=>void|Promise<void>):Promise<void>{
      if(inFlight)return inFlight;
      const expected=revision,active=registration;
      const current=Promise.resolve().then(async()=>{
        if(revision!==expected)throw changed();
        await active?.guard();
        if(revision!==expected||registration!==active)throw changed();
        await action();
      }).finally(()=>{if(inFlight===current)inFlight=undefined;});
      inFlight=current;return current;
    },
    get pending(){return !!inFlight;},
  };
}

/** Save again when edits arrive during an in-flight write, never leave on an older snapshot. */
export async function flushStableDraft({snapshot,flush,maxAttempts=3}:{snapshot:()=>string;flush:()=>Promise<void>;maxAttempts?:number}):Promise<void>{
  if(!Number.isInteger(maxAttempts)||maxAttempts<1||maxAttempts>20)throw new TypeError('保存核对次数需要 1 至 20 的整数。');
  for(let attempt=0;attempt<maxAttempts;attempt++){
    const before=snapshot();await flush();
    if(snapshot()===before)return;
  }
  throw new Error('保存期间正文或资料仍在变化，请停止修改后重新离开；当前页面已保留。');
}

/** Keep registration stable while every retry saves the latest render's draft and callbacks. */
export function createLatestLeaveGuard<T>(initial:T,options:{fingerprint:(state:T)=>string;flush:(state:T)=>Promise<void>}):{update:(next:T)=>void;guard:LeaveGuard}{
  let current=initial;
  const guard:LeaveGuard=()=>flushStableDraft({snapshot:()=>options.fingerprint(current),flush:()=>options.flush(current)});
  return {update(next:T){current=next;},guard};
}
