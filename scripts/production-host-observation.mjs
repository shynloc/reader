/** Synthetic-only observation contract. The default CLI never connects anywhere.
 * Neither mock output nor its digest is an attestation or production capability. */
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {lstat,realpath} from 'node:fs/promises';
import {isProxy} from 'node:util/types';
import {basename} from 'node:path';

const hash=/^[a-f0-9]{64}$/, image=/^sha256:[a-f0-9]{64}$/, decimal=/^[1-9][0-9]{0,19}$/, daemon=/^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const check=(value)=>{if(!value)throw Object.assign(new Error('Synthetic observation refused.'),{code:'observation_refused'});};
const freeze=(value)=>{for(const item of Object.values(value))if(item&&typeof item==='object')freeze(item);return Object.freeze(value);};

// Every token and SQL string is fixed here: there is no operator-selected host,
// executable, container, path, query, format template, environment or command.
// The local runner below accepts only these requests and verifies expected IDs.
const daemonArgs=['info','--format','{{.ID}}'];
const containerFormat='{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}\t{{if .State.Health}}{{json .State.Health.Status}}{{else}}null{{end}}\t{{json (index .Config.Labels "com.docker.compose.project")}}\t{{json (index .Config.Labels "com.docker.compose.service")}}\t{{with index .NetworkSettings.Networks "reader_reader_net"}}{{json .NetworkID}}{{else}}null{{end}}';
const networkFormat='{{json .Id}}\t{{json .Driver}}{{range $id, $member := .Containers}}\t{{json $id}}\t{{json $member.Name}}{{end}}';
export const fixedObservationRequests=freeze({
  daemon:{kind:'docker',args:daemonArgs},
  postgres:{kind:'docker',args:['container','inspect','--format',containerFormat,'reader-postgres-1']},
  web:{kind:'docker',args:['container','inspect','--format',containerFormat,'reader-web-1']},
  network:{kind:'docker',args:['network','inspect','--format',networkFormat,'reader_reader_net']},
  database:{kind:'postgres',host:'/var/run/postgresql',port:5432,database:'reader',role:'reader',transaction:'REPEATABLE READ READ ONLY',sql:"SELECT pg_catalog.current_database() AS database_name,(SELECT oid::pg_catalog.text FROM pg_catalog.pg_database WHERE datname OPERATOR(pg_catalog.=) pg_catalog.current_database()) AS database_oid,(pg_catalog.pg_control_system()).system_identifier::pg_catalog.text AS system_identifier,pg_catalog.current_setting('server_version_num') AS server_version,current_user AS role,(pg_catalog.extract('epoch',pg_catalog.pg_postmaster_start_time()) OPERATOR(pg_catalog.*) 1000000)::pg_catalog.numeric(30,0)::pg_catalog.text AS postmaster_start"}
});

export const productionHostObservationPlan=freeze({format:'reader-production-host-observation-plan/1',mode:'plan',hostContacted:false,dockerContacted:false,databaseContacted:false,environmentRead:false,filesRead:false,signatureCreated:false,productionCapabilityGranted:false,productionReleaseReady:false,
  usage:'Explicit --observe-local-read-only requires expected daemon, PostgreSQL container, web container and network IDs. They constrain actual observations but never grant trust.',
  limitations:['The local observation is unsigned and is not an independently pinned host proof or deployment approval.','It does not inspect mounts, filesystem identity, source sealing, writer quiescence, database contents or sequence values.','No signer, authority, production launcher or maintenance controller is configured.']});
export function parseProductionHostObservationOptions(args){
  check(Array.isArray(args));if(args.length===0||args.length===1&&args[0]==='--plan')return 'plan';
  check(args.length===5&&args[0]==='--observe-local-read-only');const values={};for(const item of args.slice(1)){check(typeof item==='string');const matched=/^--expected-(daemon|postgres|web|network)=([A-Za-z0-9:._-]+)$/.exec(item);check(matched&&!Object.hasOwn(values,matched[1]));values[matched[1]]=matched[2];}
  const pins=validateExpectedPins(values);return {mode:'local',pins};
}
function shape(value,keys){check(value&&typeof value==='object'&&!Array.isArray(value)&&!isProxy(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value)));const ds=Object.getOwnPropertyDescriptors(value);check(Reflect.ownKeys(ds).length===keys.length&&keys.every(key=>Object.hasOwn(ds,key)&&ds[key].enumerable&&Object.hasOwn(ds[key],'value')));return Object.fromEntries(keys.map(key=>[key,ds[key].value]));}
const matches=(value,pattern)=>typeof value==='string'&&pattern.test(value);
function validateExpectedPins(raw){const p=shape(raw,['daemon','postgres','web','network']);check(matches(p.daemon,daemon)&&[p.postgres,p.web,p.network].every(value=>matches(value,hash))&&new Set([p.postgres,p.web,p.network]).size===3);return Object.freeze(p);}
function readContainer(raw,name,service){const c=shape(raw,['id','name','image','running','health','project','service','networkId']);check(matches(c.id,hash)&&c.name==='/'+name&&matches(c.image,image)&&typeof c.running==='boolean'&&(c.health===null||typeof c.health==='string'&&c.health.length<=32)&&c.project==='reader'&&c.service===service&&(c.networkId===null||matches(c.networkId,hash)));return c;}
function readDatabase(raw){const d=shape(raw,['database_name','database_oid','system_identifier','server_version','role','postmaster_start']);check(d.database_name==='reader'&&d.role==='reader'&&matches(d.database_oid,decimal)&&BigInt(d.database_oid)<=4294967295n&&matches(d.system_identifier,decimal)&&BigInt(d.system_identifier)<=18446744073709551615n&&matches(d.server_version,/^16[0-9]{4}$/)&&matches(d.postmaster_start,decimal)&&BigInt(d.postmaster_start)<=9223372036854775807n);return d;}
function readNetwork(raw){const n=shape(raw,['id','driver','members']);check(matches(n.id,hash)&&n.driver==='bridge'&&Array.isArray(n.members)&&!isProxy(n.members)&&n.members.length<=1024);const descriptors=Object.getOwnPropertyDescriptors(n.members),keys=Reflect.ownKeys(descriptors);check(keys.length===n.members.length+1&&Object.hasOwn(descriptors,'length'));const members=[];for(let i=0;i<n.members.length;i++){const entry=descriptors[String(i)];check(entry&&entry.enumerable&&Object.hasOwn(entry,'value'));const m=shape(entry.value,['id','name']);check(matches(m.id,hash)&&matches(m.name,/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/));members.push(m);}members.sort((a,b)=>a.id.localeCompare(b.id));check(new Set(members.map(x=>x.id)).size===members.length&&new Set(members.map(x=>x.name)).size===members.length);return {id:n.id,driver:n.driver,members};}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const networkDigest=(n)=>createHash('sha256').update('reader-synthetic-network-membership:v1\0'+JSON.stringify(n.members)).digest('hex');

/** Only synthetic in-memory fixtures may call this function. Nothing returned is
 * provenance-verified, independently pinned, signed, or accepted by v2 authority. */
async function observe(synthetic,source,expectedPins){
  const a=shape(synthetic,['read','now']);check(typeof a.read==='function'&&typeof a.now==='function');
  let start,end;try{
    start=a.now();check(Number.isSafeInteger(start)&&start>=0);
    const daemonBefore=await a.read(fixedObservationRequests.daemon);check(typeof daemonBefore==='string'&&daemon.test(daemonBefore));
    const pg=readContainer(await a.read(fixedObservationRequests.postgres),'reader-postgres-1','postgres');
    const web=readContainer(await a.read(fixedObservationRequests.web),'reader-web-1','web');
    const net=readNetwork(await a.read(fixedObservationRequests.network));
    check(pg.running&&pg.health==='healthy'&&pg.networkId===net.id&&net.members.some(x=>x.id===pg.id&&x.name==='reader-postgres-1')&&pg.id!==web.id&&net.members.every(x=>x.id===pg.id&&x.name==='reader-postgres-1'||x.id===web.id&&x.name==='reader-web-1'));
    if(web.running)check(web.networkId===net.id&&net.members.some(x=>x.id===web.id&&x.name==='reader-web-1'));
    if(expectedPins){const p=validateExpectedPins(expectedPins);check(daemonBefore===p.daemon&&pg.id===p.postgres&&web.id===p.web&&net.id===p.network);}
    const database=readDatabase(await a.read(fixedObservationRequests.database));
    const secondDatabase=readDatabase(await a.read(fixedObservationRequests.database));
    const secondPg=readContainer(await a.read(fixedObservationRequests.postgres),'reader-postgres-1','postgres');
    const secondWeb=readContainer(await a.read(fixedObservationRequests.web),'reader-web-1','web');
    const secondNetwork=readNetwork(await a.read(fixedObservationRequests.network));
    const daemonAfter=await a.read(fixedObservationRequests.daemon);
    end=a.now();check(Number.isSafeInteger(end)&&end>=start&&end-start<=120000&&daemonBefore===daemonAfter&&same(pg,secondPg)&&same(web,secondWeb)&&same(net,secondNetwork)&&same(database,secondDatabase));
    return {format:'reader-partial-host-observation/1',source,observedFrom:new Date(start).toISOString(),observedTo:new Date(end).toISOString(),daemonId:daemonBefore,pgContainerId:pg.id,pgImageId:pg.image,pgRunning:pg.running,pgHealth:pg.health,webContainerId:web.id,webImageId:web.image,webRunning:web.running,networkId:net.id,syntheticNetworkMembershipSha256:networkDigest(net),pgDatabase:database.database_name,pgDatabaseOid:database.database_oid,pgSystemIdentifier:database.system_identifier,pgServerVersion:database.server_version,pgRole:database.role,pgPostmasterStartEpochMicros:database.postmaster_start,provenanceVerified:false,freshnessVerified:false,writerQuiescenceVerified:false,sourceSealed:false,hostSignatureVerified:false,productionCapabilityGranted:false,productionReleaseReady:false};
  }catch{throw Object.assign(new Error('Synthetic observation refused.'),{code:'observation_refused'});}
}
export async function observeSyntheticProductionHost(synthetic,expectedPins){return observe(synthetic,'synthetic-adapter-only',expectedPins);}

// Only selected Go-template fields leave the Docker process. The JSON for the
// full inspected object, including Config.Env, is never captured by this code.
// A character device cannot contain a Docker config or be made into a directory.
const dockerBase=Object.freeze(['--host','unix:///var/run/docker.sock','--config','/dev/null']);
const sql='BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL search_path = pg_catalog; '+fixedObservationRequests.database.sql+'; COMMIT;';
// Docker exec inherits the container environment, independently of the clean
// host Docker-CLI environment. Clear it inside the container before libpq starts.
const databaseArgs=id=>['exec',id,'/usr/bin/env','-i','PATH=/usr/local/bin:/usr/bin:/bin','HOME=/dev/null','LANG=C','LC_ALL=C','PGPASSFILE=/dev/null/pgpass','PGCONNECT_TIMEOUT=3','/usr/local/bin/psql','-X','-q','-t','-A','-F','\t','-v','ON_ERROR_STOP=1','-h','/var/run/postgresql','-p','5432','-U','reader','-d','reader','-c',sql];
function jsonPart(value){try{return JSON.parse(value);}catch{check(false);}}
function tabFields(text,count){check(typeof text==='string'&&Buffer.byteLength(text)<=262144&&!text.includes('\r'));const lines=text.endsWith('\n')?text.slice(0,-1):text;check(!lines.includes('\n'));const parts=lines.split('\t');check(parts.length===count);return parts;}
function containerOutput(text){const p=tabFields(text,8).map(jsonPart);return {id:p[0],name:p[1],image:p[2],running:p[3],health:p[4],project:p[5],service:p[6],networkId:p[7]};}
function networkOutput(text){check(typeof text==='string'&&Buffer.byteLength(text)<=262144&&!text.includes('\r'));const line=text.endsWith('\n')?text.slice(0,-1):text;check(!line.includes('\n'));const parts=line.split('\t');check(parts.length>=2&&parts.length<=2050&&parts.length%2===0);const members=[];for(let i=2;i<parts.length;i+=2)members.push({id:jsonPart(parts[i]),name:jsonPart(parts[i+1])});return {id:jsonPart(parts[0]),driver:jsonPart(parts[1]),members};}
function databaseOutput(text){const p=tabFields(text,6);return {database_name:p[0],database_oid:p[1],system_identifier:p[2],server_version:p[3],role:p[4],postmaster_start:p[5]};}
function adapter(execute,now){let pgId;return {now,async read(request){
  check(Object.values(fixedObservationRequests).includes(request));
  if(request===fixedObservationRequests.database){check(matches(pgId,hash));return databaseOutput(await execute([...dockerBase,...databaseArgs(pgId)]));}
  const text=await execute([...dockerBase,...request.args]);
  if(request===fixedObservationRequests.daemon){check(typeof text==='string'&&Buffer.byteLength(text)<=1024&&/^[A-Za-z0-9:._-]+\n?$/.test(text));return text.replace(/\n$/,'');}
  if(request===fixedObservationRequests.network)return networkOutput(text);
  const result=containerOutput(text);if(request===fixedObservationRequests.postgres){const valid=readContainer(result,'reader-postgres-1','postgres');if(pgId!==undefined)check(pgId===valid.id);pgId=valid.id;}return result;
}};}
/** Injected execution is strictly a synthetic test facility and returns no authority. */
export function syntheticLocalObservationAdapter(execute,now){check(typeof execute==='function'&&typeof now==='function');return adapter(execute,now);}
async function assertLocalTransport(){
  check(process.platform==='linux');const binary=await lstat('/usr/bin/docker',{bigint:true}),socket=await lstat('/var/run/docker.sock',{bigint:true}),nullDevice=await lstat('/dev/null',{bigint:true});
  check(binary.isFile()&&!binary.isSymbolicLink()&&binary.uid===0n&&(binary.mode&0o022n)===0n&&await realpath('/usr/bin/docker')==='/usr/bin/docker');
  check(socket.isSocket()&&!socket.isSymbolicLink()&&socket.uid===0n&&await realpath('/var/run/docker.sock')==='/run/docker.sock');
  check(nullDevice.isCharacterDevice()&&!nullDevice.isSymbolicLink()&&nullDevice.uid===0n&&await realpath('/dev/null')==='/dev/null');
}
function nativeExecute(args){return new Promise((resolve,reject)=>{
  const child=spawn('/usr/bin/docker',args,{shell:false,stdio:['ignore','pipe','pipe'],env:{PATH:'/usr/bin:/bin',HOME:'/dev/null',DOCKER_CONFIG:'/dev/null',LANG:'C',LC_ALL:'C'}});let output=[],size=0,stderrSize=0,failed=false;
  const stop=()=>{failed=true;child.kill('SIGKILL');};const timer=setTimeout(stop,10000);
  child.stdout.on('data',chunk=>{size+=chunk.length;if(size>262144)stop();else output.push(chunk);});child.stderr.on('data',chunk=>{stderrSize+=chunk.length;if(stderrSize>65536)stop();});child.on('error',()=>{failed=true;});child.on('close',code=>{clearTimeout(timer);if(failed||code!==0){reject(new Error('native observation failed'));return;}try{resolve(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(output)));}catch{reject(new Error('native observation failed'));}});
});}
async function observeLocalReadOnly(pins){await assertLocalTransport();return observe(adapter(nativeExecute,()=>Date.now()),'local-read-only-unsigned',pins);}

if(process.argv[1]&&basename(process.argv[1])==='production-host-observation.mjs'){
  (async()=>{const mode=parseProductionHostObservationOptions(process.argv.slice(2));const result=mode==='plan'?productionHostObservationPlan:await observeLocalReadOnly(mode.pins);process.stdout.write(JSON.stringify(result)+'\n');})().catch(()=>{process.stderr.write(JSON.stringify({ok:false,code:'observation_refused'})+'\n');process.exitCode=1;});
}
