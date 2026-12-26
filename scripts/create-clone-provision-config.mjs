/** Assemble non-secret automation configs from selected and observed paths.
 * It neither starts SSH nor reads credentials, and uses fresh QA paths. */
import {readFileSync,writeFileSync,lstatSync,realpathSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {makeWorkflow} from './create-clone-workflow.mjs';
const fail=()=>{throw Error('provision_configuration_refused');};
try{
 if(process.argv.length!==3)fail();const v=JSON.parse(readFileSync(process.argv[2],'utf8'));
 const keys=['sshAlias','releaseDirectory','ownerKeyPath','ownerPublicKeyPath','hostPublicKeyPath','ownerPublicKeySha256','hostPublicKeySha256','freezePolicyPath','baseFactsPath','freshPgFactsPath','sourcePackagePath','runnerIPv4'];
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||!keys.every(k=>typeof v[k]==='string'&&v[k]))fail();
 if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v.sshAlias)||!['ownerPublicKeySha256','hostPublicKeySha256'].every(k=>/^[a-f0-9]{64}$/.test(v[k])&&!/^0+$/.test(v[k]))||v.ownerPublicKeySha256===v.hostPublicKeySha256)fail();
 for(const k of ['ownerKeyPath','ownerPublicKeyPath','hostPublicKeyPath','freezePolicyPath','baseFactsPath','freshPgFactsPath'])if(lstatSync(v[k]).isSymbolicLink()||!lstatSync(v[k]).isFile())fail();
 if(!lstatSync(v.releaseDirectory).isDirectory())fail();
 const root=resolve(dirname(fileURLToPath(import.meta.url)),'..'),qa=realpathSync(join(root,'qa')),nonce=randomUUID();
 const base=join(qa,'clone-base-'+nonce),pg=join(qa,'clone-pg-'+nonce),post=join(qa,'clone-post-'+nonce),workflowPath=join(qa,'clone-workflow-'+nonce+'.json'),provisionPath=join(qa,'clone-provision-'+nonce+'.json');
 const workflow=makeWorkflow({sshAlias:v.sshAlias,releaseDirectory:resolve(v.releaseDirectory),ownerKeyPath:resolve(v.ownerKeyPath),ownerPublicKeyPath:resolve(v.ownerPublicKeyPath),hostPublicKeyPath:resolve(v.hostPublicKeyPath),expectedOwnerSha256:v.ownerPublicKeySha256,expectedHostSha256:v.hostPublicKeySha256,writerPolicyPath:join(post,'quarantine.json'),runnerPolicyPath:join(base,'production-runner.json'),mediaObservationPath:join(post,'media-observation.json'),sourcePackagePath:resolve(v.sourcePackagePath),qaDirectory:qa});
 const provision={sshAlias:v.sshAlias,ownerKeyPath:resolve(v.ownerKeyPath),ownerPublicKeySha256:v.ownerPublicKeySha256,freezePolicyPath:resolve(v.freezePolicyPath),baseFactsPath:resolve(v.baseFactsPath),freshPgFactsPath:resolve(v.freshPgFactsPath),sourcePackagePath:resolve(v.sourcePackagePath),baseOutputDirectory:base,pgOutputDirectory:pg,sourceObservationPath:join(qa,'clone-source-'+nonce+'.json'),runnerIPv4:v.runnerIPv4,postcloneFactsPath:join(qa,'clone-observed-'+nonce+'.json'),postcloneOutputDirectory:post,workflowPath,restartPolicyPath:join(qa,'clone-restart-'+nonce+'.json')};
 writeFileSync(workflowPath,JSON.stringify(workflow,null,2)+'\n',{flag:'wx',mode:0o600});
 writeFileSync(provisionPath,JSON.stringify(provision,null,2)+'\n',{flag:'wx',mode:0o600});
 process.stdout.write(JSON.stringify({format:'reader-provision-config-created/1',workflowPath,provisionPath,sourcePackagePath:provision.sourcePackagePath,authorizationGranted:false})+'\n');
}catch{process.stderr.write('{"ok":false,"code":"provision_configuration_refused"}\n');process.exitCode=1;}
