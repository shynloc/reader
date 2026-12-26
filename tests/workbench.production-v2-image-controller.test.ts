import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createPublicKey,verify} from 'node:crypto';
import {productionV2ContainerArgs,productionV2Names} from '../scripts/verify-production-v2-image.mjs';

const controller=readFileSync('tests/fixtures/production-v2-image-controller.cjs','utf8');
const signer=readFileSync('scripts/production-v2-test-signer.cjs','utf8');
test('fixture controller fits the verifier and Windows process command-line limits',()=>{
  // The verifier passes the controller as one node -e argument. Account for
  // quoting and backslashes conservatively, plus 512 characters for docker's
  // executable path; fixture secrets are sent separately on stdin.
  assert.ok(controller.length<=25000,'controller exceeds verifier limit');
  assert.ok(Buffer.byteLength(controller,'utf8')<=25000,'controller byte size exceeds limit');
  assert.ok(signer.length<=8192,'nested signer exceeds fixture input limit');
  const names=productionV2Names('a'.repeat(24),'prepare-before');
  for(const kind of ['init','runner']){
    const args=productionV2ContainerArgs(names,kind,'sha256:'+'b'.repeat(64),controller,20);
    const conservativeLength=512+args.reduce((total,arg)=>total+arg.length+3+(arg.match(/["\\]/g)||[]).length*2,0);
    assert.ok(conservativeLength<32767,'Windows CreateProcess command line is too long');
  }
});
test('v2 controller explicitly covers four fault cases and never claims production release',()=>{
  assert.doesNotThrow(()=>new Function('require','process',controller));assert.doesNotThrow(()=>new Function('require','process',signer));
  for(const value of ['prepare-before','prepare-after','apply-before','apply-after','not-applied-verified','applied-verified','synthetic_lost_commit_response','oldBackendAbsent','private_table_hash'])assert.ok(controller.includes(value),value);
  assert.match(controller,/productionReleaseReady:false/);assert.match(controller,/host:'postgres'/);assert.match(controller,/signSynthetic\(input\.signerProgram/);assert.match(signer,/synthetic-v2-image/);assert.doesNotMatch(signer,/privateKey.*console\.log/);
});
test('separate synthetic signer announces a public key before accepting input and keeps its private key private',()=>{
  // This checks the process protocol with a deliberately stubbed parser. Real
  // signature/profile/nonce verification remains the job of the image E2E.
  const shim="const Module=require('node:module'),load=Module._load;Module._load=function(name,...rest){if(name==='/app/release/src/lib/workbench/production-host-attestation.js')return {productionHostProfileFingerprint:()=> 'a'.repeat(64),productionHostAttestationSigningBytes:()=>Buffer.from('synthetic-payload')};return load.call(this,name,...rest);};\n";
  const profile={profileId:'synthetic-v2-image',keyId:'synthetic-ed25519',daemonId:'synthetic-daemon-'+'1'.repeat(24),composeProject:'synthetic-reader',webRunning:false,runnerRootReadOnly:true,runnerDockerSocketMounted:false},payload={profile,unsigned:{profileSha256:'a'.repeat(64)},expectedProfileSha256:'a'.repeat(64)};
  const run=spawnSync(process.execPath,['-e',shim+signer],{input:JSON.stringify(payload),encoding:'utf8',timeout:10000});assert.equal(run.status,0);const lines=run.stdout.trim().split('\n').map(line=>JSON.parse(line));assert.equal(lines.length,2);assert.equal(lines[0].ready,true);assert.equal(lines[1].ok,true);assert.equal(lines[1].profileSha256,'a'.repeat(64));assert.equal(verify(null,Buffer.from('synthetic-payload'),createPublicKey({key:Buffer.from(lines[0].publicKey,'base64'),type:'spki',format:'der'}),Buffer.from(lines[1].signature,'base64url')),true);assert.equal(run.stdout.includes('PRIVATE KEY'),false);
  const denied=spawnSync(process.execPath,['-e',shim+signer],{input:JSON.stringify({...payload,profile:{...profile,profileId:'production'}}),encoding:'utf8',timeout:10000});assert.equal(denied.status,1);const messages=denied.stdout.trim().split('\n').map(line=>JSON.parse(line));assert.equal(messages[0].ready,true);assert.equal(messages[1].ok,false);assert.equal(Object.hasOwn(messages[1],'signature'),false);
});
