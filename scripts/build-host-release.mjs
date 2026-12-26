/** Assemble the host-side controller sources as a separate, non-executable
 * deployment artifact. This does not install, sign, verify or start anything. */
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdir,open,realpath} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const FILES=Object.freeze([
 'scripts/host_boot_guard.py','scripts/host_clone_identity.py','scripts/host_clone_pg_import.py','scripts/host_container_hba_control.py','scripts/host_container_hba_snapshot.py','scripts/host_cutover_release.py','scripts/host_docker_runner_binding.py','scripts/host_fence_lifetime.py',
 'scripts/host_retirement_control.py','scripts/host_window_retirement_protocol.py','scripts/host_retirement_archive.py','scripts/host_retirement_manifest.py','scripts/host_retirement_nft.py','scripts/host_retirement_media.py','scripts/host_retirement_window.py','scripts/host_state_provision.py','scripts/host_fresh_media_volume.py','scripts/host_early_recovery.py','scripts/host_hba_backup.py','scripts/host_hba_snapshot.py','scripts/host_maintenance_journal.py','scripts/host_maintenance_genesis.py',
 'scripts/host_media_attestation.py','scripts/host_media_mount_audit.py','scripts/host_media_observer.py','scripts/host_media_process_audit.py','scripts/host_media_quarantine.py',
 'scripts/host_network_quarantine.py','scripts/host_pg_observer.py','scripts/host_postgres_quarantine.py','scripts/host_preholder_approvals.py','scripts/host_reader_source_entry.py','scripts/host_reader_source_freeze.py','scripts/host_reader_restart_window.py','scripts/host_source_release.py',
 'scripts/host_production_authority.py','scripts/host_production_bootstrap.py','scripts/host_production_diagnostics.py','scripts/host_production_gate_service.py','scripts/host_production_runner.py','scripts/host_quarantine_approval.py',
 'scripts/host_quarantine_coordinator.py','scripts/host_quarantine_entry.py','scripts/host_topic_signing.py','scripts/host_reconcile_observer.py','scripts/host_postclone_observer.py','scripts/host_traffic_switch.py','scripts/host_release_entry.py','scripts/host_release_peer.py',
 'scripts/host_release_service.py','scripts/host_release_status_channel.py','scripts/host_window_journal.py',
 'scripts/host_writer_quarantine.py','scripts/sign-host-quarantine-review.mjs','scripts/reader-workbench-status-runner.service','scripts/reader-workbench-quarantine-holder.service','scripts/reader-workbench-source-freeze.service',
 'docs/WORKBENCH-HOST-CONTROLLER-IMPLEMENTATION-2026-10-30.md',
 'docs/WORKBENCH-HOST-APPROVAL-SIGNING.md',
 'docs/WORKBENCH-CLONE-BOOTSTRAP-DELIVERY.md',
 'docs/WORKBENCH-CLONE-MULTISTAGE-RUNBOOK.md',
 'docs/WORKBENCH-PRIVATE-MEDIA-IMPLEMENTATION-2026-10-30.md',
 'docs/WORKBENCH-READER-CLONE-IMPLEMENTATION.md',
 'docs/WORKBENCH-MEDIA-WRITABLE-ALIAS.md',
 'docs/WORKBENCH-READER-SOURCE-FREEZE.md',
]);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const stamp=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(':');
const refuse=()=>{throw new Error('Host release assembly refused. Existing output and other files were not removed.');};
async function source(relative){
 const file=join(ROOT,...relative.split('/')),stat=await lstat(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size<1||stat.size>2_000_000||await realpath(file)!==file)refuse();
 const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW||0));try{const opened=await handle.stat();if(stamp(opened)!==stamp(stat))refuse();const bytes=await handle.readFile(),after=await handle.stat(),linked=await lstat(file);if(stamp(after)!==stamp(opened)||stamp(linked)!==stamp(opened))refuse();return bytes;}finally{await handle.close();}
}
async function createFile(path,bytes){const handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW||0),0o600);try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}}
export async function buildHostRelease(outputDirectory){
 if(typeof outputDirectory!=='string'||!isAbsolute(outputDirectory)||/[\x00-\x1f]/.test(outputDirectory)||resolve(outputDirectory)!==outputDirectory)refuse();
 const parent=dirname(outputDirectory),actualParent=await realpath(parent),parentStat=await lstat(parent);if(actualParent!==parent||!parentStat.isDirectory()||parentStat.isSymbolicLink())refuse();
 // Gather all files before creating the output; a partial output is retained for
 // explicit inspection rather than silently removed if the later write fails.
 const items=[];for(const name of FILES){const bytes=await source(name);items.push({name,bytes,sha256:sha(bytes),size:bytes.length});}
 await mkdir(outputDirectory,{mode:0o700});await mkdir(join(outputDirectory,'scripts'),{mode:0o700});await mkdir(join(outputDirectory,'docs'),{mode:0o700});
 for(const item of items)await createFile(join(outputDirectory,...item.name.split('/')),item.bytes);
 const manifest={format:'reader-host-source-bundle/1',productionReleaseReady:false,signature:null,files:items.map(({name,sha256,size})=>({name,sha256,size}))};
 const bytes=Buffer.from(JSON.stringify(manifest,null,2)+'\n');await createFile(join(outputDirectory,'manifest.json'),bytes);
 return {format:manifest.format,files:items.length,manifestSha256:sha(bytes),productionReleaseReady:false};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2);if(args.length===1&&args[0]==='--plan')process.stdout.write(JSON.stringify({format:'reader-host-source-bundle-plan/1',files:FILES,productionReleaseReady:false,installs:false,starts:false})+'\n');
 else if(args.length===2&&args[0]==='--output-dir')buildHostRelease(args[1]).then(value=>process.stdout.write(JSON.stringify(value)+'\n')).catch(()=>{process.stderr.write('Host release assembly failed; any partial output was retained for inspection.\n');process.exitCode=1;});
 else{process.stderr.write('Use --plan or --output-dir <new absolute directory>.\n');process.exitCode=2;}
}
