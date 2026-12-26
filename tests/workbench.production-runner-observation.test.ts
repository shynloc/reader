import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {observeSyntheticRunner,parseRunnerObservationOptions,runnerObservationPlan} from '../scripts/production-runner-observation.mjs';

const pins={daemon:'SYNTHETIC-DAEMON',runner:'a'.repeat(64),image:'sha256:'+'b'.repeat(64),postgres:'c'.repeat(64),network:'d'.repeat(64),state:'fixture-state',media:'fixture-media'};
const args=['--observe-local-read-only',...Object.entries(pins).map(([key,value])=>'--expected-'+key+'='+value)];
function fixture(){return {runner:[pins.runner,'/reader-production-release-runner',pins.image,true,'nextjs',true,false,'reader_reader_net','','private',['ALL'],null,['no-new-privileges'],pins.network,1,'rw,noexec,nosuid,size=67108864',false,false,false,false,'volume',pins.media,'/app/var/media',true,'volume',pins.state,'/run/reader-release-state',true],network:[pins.network,'bridge',pins.runner,'reader-production-release-runner',pins.postgres,'reader-postgres-1']};}
function adapter(mutate?:(kind:string,count:number,value:any[])=>any[]){const calls:string[][]=[],counts:Record<string,number>={},f=fixture();return {calls,async execute(args:string[]){calls.push(args);assert.deepEqual(args.slice(0,4),['--host','unix:///var/run/docker.sock','--config','/dev/null']);const rest=args.slice(4);if(rest[0]==='info')return pins.daemon+'\n';const kind=rest[0]==='container'?'runner':rest[0]==='network'?'network':'';assert.ok(kind);assert.equal(rest.at(-1),kind==='runner'?'reader-production-release-runner':'reader_reader_net');counts[kind]=(counts[kind]||0)+1;let result=structuredClone(f[kind as keyof typeof f]);if(mutate)result=mutate(kind,counts[kind],result);return result.map(value=>JSON.stringify(value)).join('\t')+'\n';}};}

test('default plan is inert and cannot select a host, path, command, key or signing mode',()=>{
 const output=JSON.parse(execFileSync(process.execPath,['scripts/production-runner-observation.mjs'],{encoding:'utf8',env:{...process.env,PRIVATE_FAKE_VALUE:'do-not-read'}}));assert.equal(output.mode,'plan');assert.equal(output.dockerContacted,false);assert.equal(output.signatureCreated,false);assert.equal(output.productionCapabilityGranted,false);assert.equal(output.productionReleaseReady,false);assert.doesNotMatch(JSON.stringify(output),/do-not-read/);assert.equal(runnerObservationPlan.filesRead,false);assert.deepEqual(parseRunnerObservationOptions(args),{mode:'local',pins});
 for(const bad of [['--execute'],['--sign'],['--host=remote'],['--input=foo'],['--sql=SELECT'],['--plan','--plan'],args.slice(0,-1),[...args,'--path=/private'],[...args.slice(0,-1),args[1]]])assert.throws(()=>parseRunnerObservationOptions(bad));
});
test('fixed non-secret fields are observed twice but never establish signed provenance',async()=>{
 const d=adapter(),r=await observeSyntheticRunner(d.execute,()=>1700000000000,pins);assert.equal(d.calls.length,6);assert.equal(r.runnerId,pins.runner);assert.equal(r.runtimeUidVerified,false);assert.equal(r.filesystemIdentityVerified,false);assert.equal(r.writerQuiescenceVerified,false);assert.equal(r.signatureCreated,false);assert.equal(r.productionCapabilityGranted,false);assert.equal(r.productionReleaseReady,false);
 const alternate=adapter((kind,_n,v)=>{if(kind==='runner'){v[4]='100:101';v.push('tmpfs',null,'/tmp',true);}return v;});assert.equal((await observeSyntheticRunner(alternate.execute,()=>1700000000000,pins)).productionReleaseReady,false);
 const source=readFileSync('scripts/production-runner-observation.mjs','utf8');assert.doesNotMatch(source,/\{\{json \.Config\.Env\}\}|process\.env|shell:true|\bsign\(/);assert.match(source,/spawn\('\/usr\/bin\/docker',args,\{shell:false/);
});
test('wrong image, namespace, privilege, capabilities, security options or mount are refused',async()=>{
 for(const [index,value] of [[0,'f'.repeat(64)],[2,'sha256:'+'f'.repeat(64)],[3,false],[4,'root'],[5,false],[6,true],[7,'host'],[8,'host'],[9,'host'],[10,[]],[11,['SYS_ADMIN']],[12,['no-new-privileges','seccomp=unconfined']],[13,'f'.repeat(64)],[14,2],[15,'rw,size=67108864'],[16,true],[17,true],[18,true],[19,true],[20,'bind'],[21,'other'],[22,'/var/run/docker.sock'],[23,false]] as const){const d=adapter((kind,_n,rows)=>{if(kind==='runner')rows[index]=value;return rows;});await assert.rejects(observeSyntheticRunner(d.execute,()=>1700000000000,pins),{code:'runner_observation_refused'},'index '+index);}
});
test('unknown network members, mismatched IDs, drift and transport failures fail without leaking content',async()=>{
 for(const mutate of [(kind:string,_n:number,v:any[])=>{if(kind==='network')v.push('f'.repeat(64),'unknown');return v;},(kind:string,n:number,v:any[])=>{if(kind==='runner'&&n===2)v[2]='sha256:'+'f'.repeat(64);return v;},(kind:string,n:number,v:any[])=>{if(kind==='network'&&n===2)v[0]='f'.repeat(64);return v;}]){const d=adapter(mutate);await assert.rejects(observeSyntheticRunner(d.execute,()=>1700000000000,pins),{code:'runner_observation_refused'});}
 await assert.rejects(observeSyntheticRunner(async()=>{throw Error('PRIVATE_FAKE_VALUE');},()=>1700000000000,pins),error=>{assert.equal((error as any).code,'runner_observation_refused');assert.doesNotMatch(String(error),/PRIVATE_FAKE_VALUE/);return true;});
 let tick=0;const d=adapter();await assert.rejects(observeSyntheticRunner(d.execute,()=>tick++?1700000120001:1700000000000,pins),{code:'runner_observation_refused'});
});
test('expected values cannot invoke untrusted object coercion or broaden the fixed target',async()=>{
 let invoked=false;const evil={...pins,runner:{toString(){invoked=true;return pins.runner;}}};await assert.rejects(observeSyntheticRunner(adapter().execute,()=>1700000000000,evil as any),{code:'runner_observation_refused'});assert.equal(invoked,false);
});
