import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import Module, {createRequire} from 'node:module';

// This process substitutes the native module before importing the real state
// entrypoint, then attempts to replace it after import. No host path is touched.
test('state entry snapshots native IO and rejects injected arguments before IO',async()=>{
  const req=createRequire(__filename),nativePath=req.resolve('../src/lib/workbench/private-release-production-state-native.ts'),statePath=req.resolve('../src/lib/workbench/private-release-production-state.ts');
  const originalNative=req(nativePath) as typeof import('../src/lib/workbench/private-release-production-state-native');
  const oldNative=req.cache[nativePath],oldState=req.cache[statePath];
  const digest=(value:string)=>createHash('sha256').update(value).digest('hex'),stableTargetFingerprint=digest('synthetic target'),stateStoreId=randomUUID();
  const marker=JSON.stringify({format:'reader-production-release-state-marker/2',stateStoreId,stableTargetFingerprint})+'\n';
  const profile={format:'reader-production-release-state-profile/2' as const,stableTargetFingerprint,stateStoreId,stateVolumeName:'synthetic',stateVolumeIdentitySha256:digest('synthetic volume'),stateDestination:'/run/reader-release-state' as const,stateCanonicalPath:'/run/reader-release-state' as const,stateDevice:'1',stateInode:'2',stateMarkerSha256:digest(marker),stateUid:100 as const,stateGid:101 as const,stateMode:448 as const,stateMarkerUid:100 as const,stateMarkerGid:101 as const,stateMarkerMode:384 as const,stateMarkerRegular:true as const,stateMarkerSymlink:false as const,stateMarkerLinks:1 as const,stateMountType:'volume' as const,statePersistent:true as const,stateOnTmpfs:false as const,stateReadWrite:true as const};
  let nativeReads=0,attackCalls=0;
  const io={async inspect(){nativeReads++;return {canonicalPath:profile.stateCanonicalPath,device:'1',inode:'2',uid:100,gid:101,mode:448,directory:true,symlink:false,markerRegular:true,markerSymlink:false,markerLinks:1,markerUid:100,markerGid:101,markerMode:384,markerSha256:digest(marker),marker,mountPoint:profile.stateDestination,filesystem:'ext4',readWrite:true,runtimeUid:100,runtimeGid:101};},async list(){return [];},async read(){return null;},async create(){throw Error('unexpected write');},async confirm(){throw Error('unexpected sync');}};
  const fakeNative=new Module(nativePath);fakeNative.filename=nativePath;fakeNative.loaded=true;fakeNative.exports={...originalNative,getNativeProductionStateIO:()=>io};req.cache[nativePath]=fakeNative;delete req.cache[statePath];
  try{
    const state=req(statePath) as typeof import('../src/lib/workbench/private-release-production-state');
    fakeNative.exports.getNativeProductionStateIO=()=>{attackCalls++;throw Error('substituted');};
    const valid={reviewedStateProfile:profile,expectedStateProfileSha256:state.productionReleaseStateProfileFingerprint(profile)};
    await state.openReviewedProductionStateStore(valid);assert.equal(nativeReads,1);assert.equal(attackCalls,0);
    const open=state.openReviewedProductionStateStore as unknown as (...args:unknown[])=>Promise<unknown>;
    for(const value of [{...valid,io},{...valid,path:'/tmp/state'},{...valid,[Symbol('x')]:1},Object.defineProperty({...valid},'x',{get(){throw Error('getter executed');}}),new Proxy(valid,{})])await assert.rejects(open(value),{code:'invalid_state_review'});
    await assert.rejects(open(valid,io),{code:'invalid_state_review'});await assert.rejects(open(valid,undefined),{code:'invalid_state_review'});assert.equal(nativeReads,1);assert.equal(attackCalls,0);
  }finally{if(oldNative)req.cache[nativePath]=oldNative;else delete req.cache[nativePath];if(oldState)req.cache[statePath]=oldState;else delete req.cache[statePath];}
});
