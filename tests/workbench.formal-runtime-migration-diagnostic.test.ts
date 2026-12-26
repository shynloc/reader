import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {formalImageIdentity,formalFixtureNames,formalMigrationCommandDiagnostic,formalMigrationContainerDiagnostic,runFormalRuntimeCommand} from '../scripts/verify-formal-image-runtime.mjs';

const secret='PRIVATE_FIXTURE_SECRET_DO_NOT_LOG';
const environment=Object.fromEntries(['SYSTEMROOT','SystemRoot','WINDIR'].filter(name=>process.env[name]).map(name=>[name,process.env[name]!]));

test('migration diagnostics expose only fixed labels, bounded exit and whitelisted signals',()=>{
 const result=formalMigrationCommandDiagnostic({reason:'nonzero_exit',exitCode:125,signal:'SIGTERM',spawnCode:secret,stdout:secret+' ECONNREFUSED',stderr:'permission denied '+secret});
 assert.deepEqual(result,{reason:'nonzero_exit',exitCode:125,signal:'SIGTERM',spawnCode:null,outputHints:['connection_refused','permission_denied']});
 const malformed=formalMigrationCommandDiagnostic({reason:secret,exitCode:999999,signal:secret,spawnCode:secret,stdout:secret,stderr:secret});
 assert.deepEqual(malformed,{reason:'unknown',exitCode:null,signal:null,spawnCode:null,outputHints:[]});
 assert.equal(JSON.stringify([result,malformed]).includes(secret),false);
 assert.equal(formalMigrationCommandDiagnostic({reason:'spawn_error',spawnCode:'ENOENT'}).spawnCode,'ENOENT');
 assert.equal(formalMigrationCommandDiagnostic({reason:'spawn_error',spawnCode:secret}).spawnCode,null);
});

test('container diagnostic requires verified fixture ownership and projects only bounded state',()=>{
 const id='a1234567890bcdef12345678',names=formalFixtureNames(id),pg='sha256:'+'b'.repeat(64);
 const candidate={name:'/'+names.migrate,image:formalImageIdentity.id,labels:{'uk.co.jintao.reader.formal-runtime-fixture':id,private:secret},user:'nextjs',network:names.network,mounts:[],running:false,exitCode:137,oomKilled:true,env:secret};
 const result=formalMigrationContainerDiagnostic(candidate,names,pg);assert.deepEqual(result,{status:'verified',running:false,exitCode:137,oomKilled:true});assert.equal(JSON.stringify(result).includes(secret),false);
 assert.deepEqual(formalMigrationContainerDiagnostic(null,names,pg),{status:'missing'});
 assert.deepEqual(formalMigrationContainerDiagnostic({...candidate,running:secret,exitCode:secret,oomKilled:secret},names,pg),{status:'verified',running:null,exitCode:null,oomKilled:null});
 for(const patch of [{name:'/production'},{image:pg},{labels:{}},{user:'root'},{network:'production'},{mounts:[{Type:'bind',Name:secret,Destination:'/private',RW:true}]}])assert.throws(()=>formalMigrationContainerDiagnostic({...candidate,...patch},names,pg));
});

test('isolated subprocess failure, spawn failure, timeout and output cap map without exposing output',async()=>{
 const attempt=async(file:string,args:string[],timeout=8000)=>{let diagnostic:any;await assert.rejects(runFormalRuntimeCommand(file,args,{cwd:process.cwd(),environment,timeout,code:'packaged_migration_failed',onDiagnostic:(value:unknown)=>{diagnostic=value;}}),error=>(error as any).fixtureCode==='packaged_migration_failed');assert.ok(diagnostic);assert.equal(JSON.stringify(diagnostic).includes(secret),false);return diagnostic;};
 const nonzero=await attempt(process.execPath,['-e',`console.error(${JSON.stringify(secret+' connection refused')});process.exit(7)`]);assert.equal(nonzero.reason,'nonzero_exit');assert.equal(nonzero.exitCode,7);assert.deepEqual(nonzero.outputHints,['connection_refused']);
 const missing=await attempt(join(tmpdir(),'reader-nonexistent-'+secret,'program.exe'),[]);assert.equal(missing.reason,'spawn_error');assert.equal(missing.spawnCode,'ENOENT');
 const timed=await attempt(process.execPath,['-e','setInterval(()=>{},1000)'],1000);assert.equal(timed.reason,'timeout');
 const overflow=await attempt(process.execPath,['-e',`process.stdout.write('x'.repeat(2000001)+${JSON.stringify(secret)});setInterval(()=>{},1000)`]);assert.equal(overflow.reason,'output_limit');
 const success=await runFormalRuntimeCommand(process.execPath,['-e',"process.stdout.write('fixture ok')"],{cwd:process.cwd(),environment,timeout:8000});assert.equal(success,'fixture ok');
});
