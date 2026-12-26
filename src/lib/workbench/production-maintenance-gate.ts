import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {ProductionHostGateChannel} from './production-host-status-channel';

/** A gate exists only while the fixed, independently authenticated host
 * production channel remains connected and its native fence remains held. */
declare const gateBrand:unique symbol;
export type VerifiedProductionMaintenanceGate={readonly [gateBrand]:true};
type HeldGate={channel:ProductionHostGateChannel;profileSha256:string;binding?:object;store?:object;source?:object;busy:boolean};
const held=new WeakMap<object,HeldGate>();
// A fixed runner owns one live host channel. Target factories reuse the same
// opaque capability; the host deliberately accepts only one connection.
let activeGate:VerifiedProductionMaintenanceGate|undefined,opening=false;

export class ProductionMaintenanceGateError extends Error{
  readonly code='maintenance_gate_unconfigured';
  constructor(){super('Production maintenance gate is not configured.');this.name='ProductionMaintenanceGateError';}
  toJSON(){return {code:this.code};}
}

/** The diagnostic channel cannot satisfy this protocol. The host production
 * endpoint asserts its independently held native gate on every exchange; a
 * disconnected or unconfigured endpoint cannot produce a capability. */
export async function openProductionMaintenanceGate():Promise<VerifiedProductionMaintenanceGate>{
 if(activeGate){await assertProductionMaintenanceGateOpened(activeGate);return activeGate;}
 if(opening)throw new ProductionMaintenanceGateError();opening=true;
 let channel:ProductionHostGateChannel|undefined;
 try{
  const path='/run/reader-release-control/client.json',dir='/run/reader-release-control',d=await lstat(dir,{bigint:true}),f=await lstat(path,{bigint:true});
  if(!d.isDirectory()||d.isSymbolicLink()||d.uid!==0n||d.gid!==101n||(d.mode&0o777n)!==0o750n||await realpath(dir)!==dir||!f.isFile()||f.isSymbolicLink()||f.nlink!==1n||f.uid!==0n||f.gid!==0n||(f.mode&0o777n)!==0o644n||f.size<1n||f.size>1024n||await realpath(path)!==path)throw new Error();
  const h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);let text:string;
  try{const current=await h.stat({bigint:true});if(current.dev!==f.dev||current.ino!==f.ino||current.size!==f.size||current.mtimeNs!==f.mtimeNs||current.ctimeNs!==f.ctimeNs)throw new Error();text=await h.readFile('utf8');const after=await h.stat({bigint:true}),linked=await lstat(path,{bigint:true});if(after.dev!==current.dev||after.ino!==current.ino||after.size!==current.size||after.mtimeNs!==current.mtimeNs||after.ctimeNs!==current.ctimeNs||linked.dev!==current.dev||linked.ino!==current.ino||linked.mtimeNs!==current.mtimeNs||linked.ctimeNs!==current.ctimeNs)throw new Error();}finally{await h.close();}
  const value=JSON.parse(text) as Record<string,unknown>;if(!value||Object.keys(value).sort().join(',')!=='generation,profileSha256'||typeof value.profileSha256!=='string'||typeof value.generation!=='string')throw new Error();
  channel=await ProductionHostGateChannel.open(value.profileSha256,value.generation);
  const gate=Object.freeze({}) as VerifiedProductionMaintenanceGate;
  held.set(gate,{channel,profileSha256:value.profileSha256,busy:false});
  activeGate=gate;
  return gate;
 }catch{channel?.close();throw new ProductionMaintenanceGateError();}finally{opening=false;}
}

/** A future implementation must independently bind source, target and window,
 * and keep the physical fence in force throughout the transaction and after
 * any uncertain COMMIT until independently reviewed reconciliation. This check
 * cannot itself substitute for a continuously enforced fence. */
export async function assertProductionMaintenanceGate(gate:VerifiedProductionMaintenanceGate,context:{source:unknown;binding:unknown;store:unknown}):Promise<void>{
 try{
  await assertProductionMaintenanceGateBootstrap(gate,{binding:context.binding,store:context.store});
  const state=gate&&held.get(gate);if(!state||!context.source||typeof context.source!=='object')throw new Error();
  const {getProductionMediaSource}=await import('./production-media-authority');
  const {getPrivateReleaseSource}=await import('./private-release-authority');
  try{getProductionMediaSource(context.source as Parameters<typeof getProductionMediaSource>[0]);}
  catch{getPrivateReleaseSource(context.source as Parameters<typeof getPrivateReleaseSource>[0]);}
  const {getVerifiedProductionHostBinding}=await import('./production-host-attestation');
  const host=getVerifiedProductionHostBinding(context.binding as Parameters<typeof getVerifiedProductionHostBinding>[0]);
  if((context.source as {fingerprint?:unknown}).fingerprint!==host.facts.sourceCapabilityFingerprint||state.source&&state.source!==context.source)throw new Error();
  state.source=context.source;await assertProductionMaintenanceGateOpened(gate);
 }catch{closeProductionMaintenanceGate(gate);throw new ProductionMaintenanceGateError();}
}

/** A separate pre-input check must bind the native gate to the host and state
 * before any package or secret is read. It is not an operation lease and cannot
 * substitute for the full source-bound check before database or media access. */
export async function assertProductionMaintenanceGateBootstrap(gate:VerifiedProductionMaintenanceGate,context:{binding:unknown;store:unknown}):Promise<void>{
 try{
  const state=gate&&held.get(gate);if(!state||!context.binding||typeof context.binding!=='object'||!context.store||typeof context.store!=='object'||state.binding&&state.binding!==context.binding||state.store&&state.store!==context.store)throw new Error();
  await assertProductionMaintenanceGateOpened(gate);
  const {getVerifiedProductionHostBinding}=await import('./production-host-attestation');
  const {assertProductionStoreBinding}=await import('./private-release-production-state');
  const binding=context.binding as Parameters<typeof getVerifiedProductionHostBinding>[0],store=context.store as Parameters<typeof assertProductionStoreBinding>[0];
  if(getVerifiedProductionHostBinding(binding).profileSha256!==state.profileSha256)throw new Error();
  await assertProductionStoreBinding(store,binding);state.binding=binding;state.store=store;
  await assertProductionMaintenanceGateOpened(gate);
 }catch{closeProductionMaintenanceGate(gate);throw new ProductionMaintenanceGateError();}
}

/** The runner may inspect no host bootstrap or state until its exact native gate
 * has been checked. This first check grants neither input nor target access. */
export async function assertProductionMaintenanceGateOpened(gate:VerifiedProductionMaintenanceGate):Promise<void>{
 const state=gate&&held.get(gate);if(!state||state.busy)throw new ProductionMaintenanceGateError();state.busy=true;
 try{await state.channel.assertHeld();}catch{closeProductionMaintenanceGate(gate);throw new ProductionMaintenanceGateError();}finally{state.busy=false;}
}
export function closeProductionMaintenanceGate(gate:VerifiedProductionMaintenanceGate){const state=gate&&held.get(gate);if(state){held.delete(gate);state.channel.close();}if(activeGate===gate)activeGate=undefined;}
/** Normal completion means only that this runner has stopped its work; it does
 * not resolve an uncertain commit or release the host fence. */
export async function finishProductionMaintenanceGate(gate:VerifiedProductionMaintenanceGate){const state=gate&&held.get(gate);if(!state||state.busy)throw new ProductionMaintenanceGateError();held.delete(gate);if(activeGate===gate)activeGate=undefined;try{await state.channel.finish();}catch{state.channel.close();throw new ProductionMaintenanceGateError();}}
