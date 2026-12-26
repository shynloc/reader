/** Narrow recovery for a proven pre-holder failure: preserve unconsumed
 * approvals, re-sign, create the one missing genesis and resume only the
 * existing first observation. Never repeats clone or media provisioning. */
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,openSync,closeSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {install,invoke,unsigned,signer,preflight,workflowValue,stageMediaObservation,cleanEnv} from './coordinate-clone-stage.mjs';
import {inspectFinalSourceHeader} from './inspect-final-source-header.mjs';
const fail=x=>{throw Error(x)};const hash=x=>createHash('sha256').update(x).digest('hex');const quote=x=>"'"+x.replaceAll("'","'\\''")+"'";
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const readCode=String.raw`import sys
sys.path.insert(0,'/usr/local/lib/reader-workbench')
import host_reader_source_entry as entry
entry._trusted_path()
import host_quarantine_approval as approval
if len(sys.argv)!=2 or sys.argv[1] not in ('media-observation.json','profile-candidate-request.json'): raise RuntimeError()
sys.stdout.buffer.write(approval._read_file(sys.argv[1],0o600,16384))`;
const ssh=async(alias,command)=>invoke('ssh',['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',alias,command],Buffer.alloc(0));
async function main(){
 if(process.argv.length!==3)fail('one original provision configuration is required');
 const c=JSON.parse(readFileSync(process.argv[2],'utf8')),workflow=JSON.parse(readFileSync(c.workflowPath,'utf8'));
 if(workflow?.format!=='reader-clone-automatic-workflow/1'||!Array.isArray(workflow.stages)||workflow.stages[0]?.name!=='probe'||!/^\w[\w.-]{0,63}$/.test(c.sshAlias))fail('invalid original configuration');
 const first=workflow.stages[0],actualRequest=await ssh(c.sshAlias,'python3 -I -c '+quote(readCode)+' '+quote('profile-candidate-request.json'));
 const request=JSON.parse(actualRequest.toString('utf8'));if(typeof request.operationId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.operationId))fail('existing observation identity invalid');
 first.profileRequest.operationId=request.operationId;
 const fd=openSync(c.sourcePackagePath,'r');let source;try{source=inspectFinalSourceHeader(fd)}finally{closeSync(fd)}
 const facts={source},candidate=workflowValue(first.profileRequest,facts),stageConfig=workflowValue(first.config,facts),prepared=preflight(stageConfig,candidate);
 if(Buffer.from(JSON.stringify(candidate)+'\n').compare(actualRequest)!==0)fail('existing profile observation differs from workflow');
 const actualMedia=await ssh(c.sshAlias,'python3 -I -c '+quote(readCode)+' '+quote('media-observation.json'));
 if(Buffer.from(JSON.stringify(stageMediaObservation(prepared.mediaObservation,candidate))+'\n').compare(actualMedia)!==0)fail('existing media observation differs');
 const names=['quarantine.json','pg-container.json','network-fence.json','media-fence.json'],policies={};
 for(const name of names)policies[name]=readFileSync(join(c.postcloneOutputDirectory,name));
 const wp=JSON.parse(policies['quarantine.json']),writerSha=hash(policies['quarantine.json']),pgSha=hash(policies['pg-container.json']);
 if(wp.version!==2||wp.runnerServicePolicySha256!==null||wp.ownerPublicKeySha256!==c.ownerPublicKeySha256||wp.pgFencePolicySha256!==pgSha||writerSha!==hash(prepared.writerBytes))fail('policy graph mismatch');
 const script=join(root,'scripts','sign-host-quarantine-review.mjs'),scopes=[['writers','writer-approval.json',pgSha],['postgres','postgres-approval.json',pgSha],['fence-holder','fence-holder-approval.json',pgSha],['network-fence','network-fence-approval.json',hash(policies['network-fence.json'])],['media-fence','media-fence-approval.json',hash(policies['media-fence.json'])]],signed=[];
 for(const [scope,name,pgPolicySha256] of scopes){const draft=await unsigned(script,['--prepare'],{scope,generation:wp.generation,writerPolicySha256:writerSha,pgPolicySha256,ownerPublicKeySha256:c.ownerPublicKeySha256});signed.push([name,await signer(script,['--sign'],draft,c.ownerKeyPath)]);}
 const retired=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --retire-unused-approvals')).toString('utf8'));
 if(retired?.format!=='reader-preholder-approvals-retired/1'||retired.count!==5||retired.authorizationGranted!==false)fail('approval preservation unconfirmed');
 for(const [name,value] of signed)await install(c.sshAlias,name,value);
 const genesis=JSON.parse((await ssh(c.sshAlias,'python3 -I /usr/local/lib/reader-workbench/host_reader_source_entry.py --create-maintenance-genesis')).toString('utf8'));
 if(genesis?.format!=='reader-maintenance-genesis-created/1'||genesis.generation!==wp.generation||genesis.policySha256!==writerSha||genesis.authorizationGranted!==false)fail('genesis unconfirmed');
 const path=join(root,'qa','resumed-workflow-'+randomUUID()+'.json');writeFileSync(path,JSON.stringify(workflow,null,2)+'\n',{flag:'wx',mode:0o600});
 process.stdout.write(JSON.stringify({format:'reader-preholder-recovery-ready/1',workflowPath:path,sourceLockRequired:true,automaticRetry:false})+'\n');
 const child=spawn(process.execPath,[join(root,'scripts','coordinate-clone-stage.mjs'),path],{stdio:['pipe','pipe','pipe'],env:cleanEnv(),windowsHide:true});child.stdout.pipe(process.stdout);child.stderr.pipe(process.stderr);
 await new Promise((ok,bad)=>{child.on('error',bad);child.on('exit',code=>code===0?ok():bad(Error('resumed workflow stopped; preserve state')))});
}
main().catch(e=>{process.stderr.write('Pre-holder recovery stopped; preserve state: '+e.message+'\n');process.exitCode=1;});
