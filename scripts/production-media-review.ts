/** Offline review helper. The candidate digest must be independently copied from
 * the verified production runner result. This grants no production authority. */
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {readFile,open,lstat} from 'node:fs/promises';
import {basename} from 'node:path';
import {preparePrivateReleaseMediaCandidate} from '../src/lib/workbench/private-release-media-candidate';
import {getVerifiedPrivateMigrationPacket} from '../src/lib/workbench/private-migration-packet';
import {createPrivateMediaInstallPlan} from '../src/lib/workbench/private-migration-media-plan';
import {disposePrivateMigrationMediaStage} from '../src/lib/workbench/private-migration-media-stage';
import {validatePrivateReleaseSourceReview} from '../src/lib/workbench/private-release-authority';
import {privateReleasePackageSource,readPrivateReleaseSecretFD} from './private-migration-release';
const hash=(x:Uint8Array)=>createHash('sha256').update(x).digest('hex');
function check(x:unknown):asserts x{if(!x)throw new Error('media review refused');}
async function readBounded(path:string,max:number){const stat=await lstat(path);check(stat.isFile()&&!stat.isSymbolicLink()&&stat.size>0&&stat.size<=max);const b=await readFile(path);check(b.length===stat.size);return b;}
async function main(){
 const args=process.argv.slice(2);check(args.length===7);const [candidatePath,expectedHash,sourcePath,envelopePath,decisionPath,stageParent,outputPath]=args;check(/^[a-f0-9]{64}$/.test(expectedHash));
 const bytes=await readBounded(candidatePath,32*1024*1024);check(hash(bytes)===expectedHash);const review=JSON.parse(bytes.toString('utf8'));
 check(review&&review.format==='reader-production-media-review-candidate/1'&&review.authorization==='not-granted'&&Array.isArray(review.targetFiles)&&review.targetFiles.length===0&&Array.isArray(review.sourceFiles)&&typeof review.targetIdentitySha256==='string'&&/^[a-f0-9]{64}$/.test(review.targetIdentitySha256));
 const envelope=JSON.parse((await readBounded(envelopePath,32*1024*1024)).toString('utf8'));const sourceReview=validatePrivateReleaseSourceReview(envelope.source);
 const decision=JSON.parse((await readBounded(decisionPath,16*1024*1024)).toString('utf8'));check(decision&&decision.format==='reader-media-owner-disposition/1'&&decision.candidateSha256===expectedHash&&Array.isArray(decision.retainUnreferenced));
 const masterKey=readPrivateReleaseSecretFD(3,'master');const candidate=await preparePrivateReleaseMediaCandidate({source:privateReleasePackageSource(sourcePath),masterKey,expected:sourceReview,approvedStageParent:stageParent});
 try{const packet=getVerifiedPrivateMigrationPacket(candidate.packet);const files=packet.media.files.map(f=>({storageKey:f.storageKey,size:f.size,sha256:f.sha256,requiresReview:f.requiresReview}));check(candidate.packet.id===review.packetId&&candidate.packet.plaintextSha256===review.packetPlaintextSha256&&packet.media.summary.inventorySha256===review.sourceMediaInventorySha256&&JSON.stringify(files)===JSON.stringify(review.sourceFiles));
 const plan=createPrivateMediaInstallPlan(candidate.packet,{targetIdentitySha256:review.targetIdentitySha256,targetFiles:review.targetFiles,approvedUnreferenced:decision.retainUnreferenced});const out=Buffer.from(JSON.stringify(plan)+'\n');check(out.length<=32*1024*1024);const file=await open(outputPath,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await file.writeFile(out);await file.sync();}finally{await file.close();}process.stdout.write(JSON.stringify({ok:true,planSha256:plan.planSha256,bytesSha256:hash(out),bytes:out.length,authorization:'not-granted'})+'\n');out.fill(0);
 }finally{await disposePrivateMigrationMediaStage(candidate.stage);bytes.fill(0);}
}
if(process.argv[1]&&/^production-media-review\.(?:ts|js|cjs)$/.test(basename(process.argv[1])))main().catch(()=>{process.stderr.write('{"ok":false,"code":"media_review_refused"}\n');process.exitCode=1;});
