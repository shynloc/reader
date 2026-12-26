// Synthetic test-only reader. This module is never packaged or connected to the
// production gate; it uses a public, fixed test key and grants no capability.
import {createHash, createHmac, timingSafeEqual} from 'node:crypto';
import {open, readdir, lstat, realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {tmpdir} from 'node:os';

const MASTER='public-synthetic-runner-host-test-key';
const HEX=/^[0-9a-f]{64}$/;
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha=value=>createHash('sha256').update(value).digest('hex');
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value);
const fingerprint=value=>sha(canonical(value));
const fail=()=>{throw Error('Synthetic state unavailable, invalid, incomplete or changed');};
const check=value=>{if(!value)fail();};
const keys=(object, names)=>check(object && typeof object==='object' && !Array.isArray(object) && Object.keys(object).sort().join('|')===names.slice().sort().join('|'));
const same=(a,b)=>canonical(a)===canonical(b);
const identity=s=>[s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join(':');
const leaseKeys=['format','sequence','operationId','operationScope','stateStoreId','stableTargetFingerprint','sourceFingerprint','imageId','bundleSha256','runnerContainerId','backend','previousLeaseSha256','reconcilesOperationId'];
const pendingKeys=['format','operationId','kind','leaseSha256','stateStoreId','stableTargetFingerprint','originalSourceFingerprint','originalImageId','originalBundleSha256','approvedPlanSha256','backend','runnerContainerId','before','after'];
const terminalKeys=['format','operationId','leaseSha256','status','checkpointSha256','resolvesOperationId'];
const backendKeys=['pid','backendStartEpochMicros','postmasterStartEpochMicros'];
const stampKeys=['schemaStage','hashDomain','algorithm','schemaSha256','dataSha256','protectedPublicSha256'];

function backend(v){keys(v,backendKeys);check(backendKeys.every(k=>typeof v[k]==='string'));check(/^[1-9]\d{0,9}$/.test(v.pid)&&BigInt(v.pid)<=2147483647n);for(const k of backendKeys.slice(1))check(/^[1-9]\d{0,18}$/.test(v[k])&&BigInt(v[k])<=9223372036854775807n);}
function stamp(v){keys(v,stampKeys);check(v.algorithm==='sha256-json-typed-pk/1'&&((v.schemaStage==='reader6'&&v.hashDomain==='reader-public6-inventory/1')||(v.schemaStage==='workbench22'&&v.hashDomain==='reader-workbench22-inventory/1'))&&[v.schemaSha256,v.dataSha256,v.protectedPublicSha256].every(x=>HEX.test(x)));}
function decode(bytes){
  check(bytes.length>0&&bytes.length<=131072);const text=bytes.toString('utf8');check(Buffer.from(text).equals(bytes));
  const parsed=JSON.parse(text);keys(parsed,['record','mac']);check(JSON.stringify(parsed)+'\n'===text&&HEX.test(parsed.mac));
  const key=createHash('sha256').update(MASTER).digest();const expected=createHmac('sha256',key).update('reader-production-release-state-record:v2\0'+fingerprint(parsed.record)).digest();key.fill(0);
  check(timingSafeEqual(Buffer.from(parsed.mac,'hex'),expected));return {record:parsed.record,sha256:sha(bytes)};
}

// Only named temporary fixture roots are accepted. This is a test guard, not
// filesystem identity, key enrollment or protection against a privileged user.
export async function compareSyntheticFixture(dir, host){
  const supplied=await lstat(dir,{bigint:true});check(supplied.isDirectory()&&!supplied.isSymbolicLink());
  const root=await realpath(dir),temp=await realpath(tmpdir());
  check(dirname(root)===temp&&/^reader-runner-observer-fixture-[a-zA-Z0-9]+$/.test(basename(root))&&root===await realpath(root));
  const start=await lstat(root,{bigint:true});check(start.isDirectory()&&!start.isSymbolicLink()&&identity(start)===identity(supplied));
  const names=(await readdir(root)).sort();check(names.length>=1&&names.length<=6);
  check(names.every(n=>/^(lease-\d{10}|(?:pending|terminal)-[0-9a-f-]{36})\.json$/.test(n)));
  const files=new Map(),identities=new Map();
  for(const name of names){
    const path=join(root,name),before=await lstat(path,{bigint:true});check(before.isFile()&&!before.isSymbolicLink()&&before.nlink===1n&&before.size>0n&&before.size<=131072n);
    const fd=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
    try{const opened=await fd.stat({bigint:true});check(identity(before)===identity(opened));const bytes=await fd.readFile();const after=await fd.stat({bigint:true});const pathAfter=await lstat(path,{bigint:true});check(identity(opened)===identity(after)&&identity(after)===identity(pathAfter));identities.set(name,identity(after));files.set(name,decode(bytes));}finally{await fd.close();}
  }
  check(same(names,(await readdir(root)).sort())&&identity(start)===identity(await lstat(root,{bigint:true})));
  for(const name of names)check(identity(await lstat(join(root,name),{bigint:true}))===identities.get(name));
  check(identity(start)===identity(await lstat(root,{bigint:true})));
  check(Array.isArray(host)&&host.length>0&&host.length<=2);
  const leases=names.filter(n=>n.startsWith('lease-'));check(leases.length===host.length);
  let previous=null,prevAfter=null,source=null,target=null,store=null;const ids=new Set(),used=new Set();
  for(let i=0;i<leases.length;i++){
    const lname='lease-'+String(i).padStart(10,'0')+'.json';check(leases[i]===lname);used.add(lname);
    const l=files.get(lname);const r=l.record;keys(r,leaseKeys);backend(r.backend);
    check(r.format==='reader-production-release-lease-record/2'&&r.sequence===i&&r.operationScope===(i===0?'prepare':'apply')&&UUID.test(r.operationId)&&UUID.test(r.stateStoreId)&&HEX.test(r.stableTargetFingerprint)&&HEX.test(r.sourceFingerprint)&&/^sha256:[a-f0-9]{64}$/.test(r.imageId)&&HEX.test(r.bundleSha256)&&HEX.test(r.runnerContainerId)&&r.previousLeaseSha256===previous&&r.reconcilesOperationId===null&&!ids.has(r.operationId));ids.add(r.operationId);
    if(i===0){source=r.sourceFingerprint;target=r.stableTargetFingerprint;store=r.stateStoreId;}else check(r.sourceFingerprint===source&&r.stableTargetFingerprint===target&&r.stateStoreId===store);
    const pname='pending-'+r.operationId+'.json',tname='terminal-'+r.operationId+'.json',p=files.get(pname),t=files.get(tname);check(p&&t);used.add(pname);used.add(tname);
    const q=p.record;keys(q,pendingKeys);backend(q.backend);stamp(q.before);stamp(q.after);
    check(q.format==='reader-production-release-pending/2'&&q.operationId===r.operationId&&q.kind===r.operationScope&&q.leaseSha256===l.sha256&&q.stateStoreId===store&&q.stableTargetFingerprint===target&&q.originalSourceFingerprint===source&&q.originalImageId===r.imageId&&q.originalBundleSha256===r.bundleSha256&&q.runnerContainerId===r.runnerContainerId&&same(q.backend,r.backend)&&HEX.test(q.approvedPlanSha256)&&!/^0+$/.test(q.approvedPlanSha256)&&q.after.schemaStage==='workbench22'&&(i===0?q.before.schemaStage==='reader6':q.before.schemaStage==='workbench22')&&!same(q.before,q.after)&&(!prevAfter||same(prevAfter,q.before)));
    const z=t.record;keys(z,terminalKeys);check(z.format==='reader-production-release-terminal/2'&&z.operationId===r.operationId&&z.leaseSha256===l.sha256&&z.status==='completed'&&z.checkpointSha256===p.sha256&&z.resolvesOperationId===null);
    const h=host[i];keys(h,['kind','operationId','source','target','image','runner','backend','plan','before','after','lease','pending','terminal']);
    check(h.kind===r.operationScope&&h.operationId===fingerprint(r.operationId)&&h.source===source&&h.target===target&&h.image===fingerprint(r.imageId)&&h.runner===fingerprint(r.runnerContainerId)&&h.backend===fingerprint(r.backend)&&h.plan===q.approvedPlanSha256&&h.before===fingerprint(q.before)&&h.after===fingerprint(q.after)&&h.lease===l.sha256&&h.pending===p.sha256&&h.terminal===t.sha256);
    previous=l.sha256;prevAfter=q.after;
  }
  check(used.size===names.length);
  return Object.freeze({state:'REVIEW_REQUIRED',syntheticKeyOnly:true,hostAuthenticated:false,fenceVerified:false,mayCommit:false,mayRetry:false,mayRelease:false});
}
