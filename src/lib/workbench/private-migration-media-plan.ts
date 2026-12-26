import {createHash} from 'node:crypto';
import {getAuthenticatedPacketMedia,getVerifiedPrivateMigrationPacket,type VerifiedPrivateMigrationPacket} from './private-migration-packet';

const HASH=/^[a-f0-9]{64}$/;
const KEY=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)$/;
type Entry={storageKey:string;size:number;sha256:string};
type Inventory={files:readonly Entry[];sha256:string};
export type PrivateMediaInstallPlan=Readonly<{format:'reader-private-media-install-plan/1';packetId:string;packetPlaintextSha256:string;sourceMediaInventorySha256:string;targetIdentitySha256:string;beforeMedia:Inventory;afterMedia:Inventory;unreferencedFiles:readonly string[];planSha256:string;authorization:'not-granted';transaction:'not-started'}>;
export type PrivateMediaPending=Readonly<{format:'reader-private-media-pending/1';planSha256:string;sourcePacketId:string;targetIdentitySha256:string;beforeMediaSha256:string;afterMediaSha256:string;beforeDatabaseSha256:string;afterDatabaseSha256:string}>;
export type PrivateMediaReconciliation={status:'not-applied'|'applied'|'database-only'|'media-only'|'diverged';holdFence:true;automaticRetry:false;automaticRelease:false;requiresIndependentEvidence:true};
export class PrivateMediaPlanError extends Error{constructor(){super('Private media migration plan is invalid.');this.name='PrivateMediaPlanError';}}
function fail():never{throw new PrivateMediaPlanError();}
function canonical(value:unknown):string{if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';if(value&&typeof value==='object')return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical((value as Record<string,unknown>)[key])).join(',')+'}';const result=JSON.stringify(value);if(result===undefined)fail();return result;}
const hash=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
function inventory(entries:readonly Entry[]):Inventory{
 if(!Array.isArray(entries)||entries.length>100000)fail();const seen=new Set<string>();
 const files=entries.map(item=>{if(!item||typeof item!=='object'||!KEY.test(item.storageKey)||seen.has(item.storageKey)||!Number.isSafeInteger(item.size)||item.size<0||!HASH.test(item.sha256))fail();seen.add(item.storageKey);return Object.freeze({storageKey:item.storageKey,size:item.size,sha256:item.sha256});}).sort((a,b)=>a.storageKey<b.storageKey?-1:a.storageKey>b.storageKey?1:0);
 return Object.freeze({files:Object.freeze(files),sha256:hash({format:'reader-media-inventory/1',files})});
}
export function privateMediaInventorySha256(entries:readonly Entry[]):string{return inventory(entries).sha256;}

/** Pure, read-only candidate. The target inventory and identity must be measured by a
 * separately trusted controller; accepting caller data here grants no filesystem access. */
export function createPrivateMediaInstallPlan(packet:VerifiedPrivateMigrationPacket,options:{targetIdentitySha256:string;targetFiles:readonly Entry[];approvedUnreferenced:readonly string[]}):PrivateMediaInstallPlan{
 const data=getVerifiedPrivateMigrationPacket(packet),staged=getAuthenticatedPacketMedia(packet);
 if(!staged||!options||!HASH.test(options.targetIdentitySha256)||!Array.isArray(options.approvedUnreferenced))fail();
 const beforeMedia=inventory(options.targetFiles),incoming=inventory(data.media.files),beforeKeys=new Set(beforeMedia.files.map(item=>item.storageKey));
 // Never silently replace existing target objects, even when the bytes appear equal.
 if(incoming.files.some(item=>beforeKeys.has(item.storageKey)))fail();
 const unreferenced=data.media.files.filter(file=>file.requiresReview).map(file=>file.storageKey).sort(),approved=[...options.approvedUnreferenced].sort();
 if(new Set(approved).size!==approved.length||approved.length!==unreferenced.length||approved.some((key,index)=>key!==unreferenced[index]))fail();
 const afterMedia=inventory([...beforeMedia.files,...incoming.files]);
 const core={format:'reader-private-media-install-plan/1' as const,packetId:packet.id,packetPlaintextSha256:packet.plaintextSha256,sourceMediaInventorySha256:data.media.summary.inventorySha256,targetIdentitySha256:options.targetIdentitySha256,beforeMedia,afterMedia,unreferencedFiles:Object.freeze(unreferenced)};
 return Object.freeze({...core,planSha256:hash(core),authorization:'not-granted' as const,transaction:'not-started' as const});
}
/** Build the database/media pending body before COMMIT. Its durable, authenticated
 * storage and exclusive lease remain the responsibility of the production controller. */
export function createPrivateMediaPending(plan:PrivateMediaInstallPlan,beforeDatabaseSha256:string,afterDatabaseSha256:string):PrivateMediaPending{
 if(!plan||plan.format!=='reader-private-media-install-plan/1'||!HASH.test(plan.planSha256)||!HASH.test(beforeDatabaseSha256)||!HASH.test(afterDatabaseSha256)||beforeDatabaseSha256===afterDatabaseSha256)fail();
 const {planSha256,authorization,transaction,...core}=plan;if(authorization!=='not-granted'||transaction!=='not-started'||hash(core)!==planSha256)fail();
 return Object.freeze({format:'reader-private-media-pending/1',planSha256,sourcePacketId:plan.packetId,targetIdentitySha256:plan.targetIdentitySha256,beforeMediaSha256:plan.beforeMedia.sha256,afterMediaSha256:plan.afterMedia.sha256,beforeDatabaseSha256,afterDatabaseSha256});
}
/** State classification is deliberately advisory. Any mixed/unknown observation
 * retains the fence and needs independently authorized reconciliation. */
export function reconcilePrivateMediaPending(pending:PrivateMediaPending,observed:{planSha256:string;sourcePacketId:string;targetIdentitySha256:string;databaseSha256:string;mediaSha256:string}):PrivateMediaReconciliation{
 if(!pending||pending.format!=='reader-private-media-pending/1'||!observed||observed.planSha256!==pending.planSha256||observed.sourcePacketId!==pending.sourcePacketId||observed.targetIdentitySha256!==pending.targetIdentitySha256||![pending.planSha256,pending.targetIdentitySha256,pending.beforeMediaSha256,pending.afterMediaSha256,pending.beforeDatabaseSha256,pending.afterDatabaseSha256,observed.databaseSha256,observed.mediaSha256].every(value=>typeof value==='string'&&HASH.test(value)))fail();
 const dbBefore=observed.databaseSha256===pending.beforeDatabaseSha256,dbAfter=observed.databaseSha256===pending.afterDatabaseSha256,mediaBefore=observed.mediaSha256===pending.beforeMediaSha256,mediaAfter=observed.mediaSha256===pending.afterMediaSha256;
 const status=dbBefore&&mediaBefore?'not-applied':dbAfter&&mediaAfter?'applied':dbAfter&&mediaBefore?'database-only':dbBefore&&mediaAfter?'media-only':'diverged';
 return {status,holdFence:true,automaticRetry:false,automaticRelease:false,requiresIndependentEvidence:true};
}
