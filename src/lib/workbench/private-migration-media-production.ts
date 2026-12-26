/** Protected production entry scaffold. It deliberately performs no filesystem
 * mutation: v2 host evidence and durable pending records currently admit only an
 * empty media inventory. A real controller, reviewed media-bound host evidence,
 * and an independently durable, single-attempt media intent are prerequisites. */
import {openProductionMaintenanceGate,assertProductionMaintenanceGate} from './production-maintenance-gate';
import {productionReleaseTargetContext,type VerifiedProductionReleaseTarget} from './private-release-production-target';
import {assertProductionStateStore,getProductionReleaseLease,type ProductionReleaseLease} from './private-release-production-state';
import {getVerifiedProductionHostBinding} from './production-host-attestation';
import {getPrivateReleaseSource} from './private-release-authority';
import {getAuthenticatedPacketMedia,type VerifiedPrivateMigrationPacket} from './private-migration-packet';
import {createPrivateMediaPending,type PrivateMediaInstallPlan} from './private-migration-media-plan';

export class ProductionMediaInstallUnavailable extends Error{readonly code='production_media_intent_unconfigured';constructor(){super('Production media installation is not configured.');this.name='ProductionMediaInstallUnavailable';}}
export async function prepareProductionMediaInstall(options:{target:VerifiedProductionReleaseTarget;lease:ProductionReleaseLease;packet:VerifiedPrivateMigrationPacket;plan:PrivateMediaInstallPlan;beforeDatabaseSha256:string;afterDatabaseSha256:string}):Promise<never>{
 // Opening must occur before reading filesystem, package data, or caller inputs.
 const gate=await openProductionMaintenanceGate();
 const context=productionReleaseTargetContext(options.target);
 await assertProductionMaintenanceGate(gate,{source:context.source,binding:context.binding,store:context.store});
 await assertProductionStateStore(context.store);
 const lease=getProductionReleaseLease(options.lease,{store:context.store,binding:context.binding,source:context.source}),host=getVerifiedProductionHostBinding(context.binding),source=getPrivateReleaseSource(context.source);
 if(source.packet!==options.packet||!getAuthenticatedPacketMedia(options.packet)||options.plan.packetId!==options.packet.id||options.plan.packetPlaintextSha256!==options.packet.plaintextSha256||options.plan.targetIdentitySha256!==host.facts.stableTargetFingerprint||lease.operationScope!=='apply')throw new ProductionMediaInstallUnavailable();
 createPrivateMediaPending(options.plan,options.beforeDatabaseSha256,options.afterDatabaseSha256);
 // No production writes until the state store can durably and independently bind
 // the media intent, file set, lease, COMMIT pending and the controller fence.
 throw new ProductionMediaInstallUnavailable();
}
