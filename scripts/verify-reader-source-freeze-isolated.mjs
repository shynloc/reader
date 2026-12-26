/** Minimal disposable PG16 proof for the source lock/dump primitives.
 * Creates one uniquely named/labelled Docker container with tmpfs-only PGDATA.
 * No existing container, named volume, environment file or production host is
 * inspected or changed. This is not an end-to-end native gate test. */
import {randomBytes} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import pg from 'pg';

const exec=promisify(execFile),sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const fail=code=>{throw Object.assign(new Error(code),{code});};
const check=(condition,code)=>{if(!condition)fail(code);};
const token=randomBytes(16).toString('hex');
const name='readerwb-freeze-fixture-'+token;
const label='reader.workbench.fixture='+token;
const password=randomBytes(32).toString('hex');
const tables=['topics','digests','digest_items','generation_runs','page_views','page_dwells'];
let containerId='',creationAttempted=false,admin,holder,writer,restored,psql;

async function docker(args,options={}){
  const result=await exec('docker',args,{windowsHide:true,timeout:60_000,maxBuffer:8*1024*1024,...options});
  return result.stdout;
}
async function identity(){
  check(/^[a-f0-9]{64}$/.test(containerId),'fixture_id_invalid');
  const item=JSON.parse(await docker(['container','inspect','--format','{{json .}}',containerId]));
  check(item.Id===containerId&&item.Name==='/'+name&&item.Config?.Labels?.['reader.workbench.fixture']===token
    &&item.Config?.Image==='postgres:16-alpine'&&item.HostConfig?.Tmpfs?.['/var/lib/postgresql/data']
    &&Array.isArray(item.Mounts)&&item.Mounts.every(mount=>mount.Type==='tmpfs'), 'fixture_identity_changed');
  return item;
}
async function dockerInput(args,input){
  return await new Promise((resolve,reject)=>{
    const child=spawn('docker',args,{windowsHide:true,stdio:['pipe','pipe','pipe']});let out=0,err=0;
    const timeout=setTimeout(()=>child.kill(),60_000);
    child.stdout.on('data',buf=>{out+=buf.length;if(out>8*1024*1024)child.kill();});
    child.stderr.on('data',buf=>{err+=buf.length;if(err>128*1024)child.kill();});
    child.on('error',error=>{clearTimeout(timeout);reject(error);});child.on('close',code=>{clearTimeout(timeout);code===0?resolve():reject(new Error('restore_failed'));});
    child.stdin.on('error',()=>{});child.stdin.end(input);
  });
}
async function connect(database,port){
  const client=new pg.Client({host:'127.0.0.1',port,user:'reader',password,database,connectionTimeoutMillis:1500});
  await client.connect();return client;
}
async function liveLock(client,backend){
  const result=await client.query("SELECT count(*)::int AS n FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_class c ON c.oid=l.relation JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE l.pid=pg_backend_pid() AND l.locktype='relation' AND l.mode='ShareLock' AND l.granted AND n.nspname='public' AND c.relname=ANY($1::text[])",[tables]);
  check(result.rows[0]?.n===6,'live_locks_missing');
  const pid=await client.query('SELECT pg_backend_pid() AS pid');check(pid.rows[0]?.pid===backend,'live_backend_changed');
}
async function psqlProtocol(sql){
  psql=spawn('docker',['exec','--interactive','--user','postgres',containerId,'/usr/local/bin/psql',
    '-X','-q','-t','-A','-v','ON_ERROR_STOP=1','-h','/var/run/postgresql','-U','reader','-d','reader'],
    {windowsHide:true,stdio:['pipe','pipe','pipe']});
  const marker='reader_fixture_'+token;let pending='';
  const response=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('fixture_psql_timeout')),10000);
    psql.stdout.on('data',chunk=>{pending+=chunk.toString('utf8');if(pending.length>65536){clearTimeout(timer);reject(new Error('fixture_psql_output'));return;}
      if(pending.includes(marker+'\n')){clearTimeout(timer);const lines=pending.trimEnd().split('\n');
        if(lines.length!==2||lines[1]!==marker){reject(new Error('fixture_psql_output'));return;}try{resolve(JSON.parse(lines[0]));}catch(error){reject(error);}}});
    psql.on('error',error=>{clearTimeout(timer);reject(error);});
    psql.on('exit',()=>{clearTimeout(timer);reject(new Error('fixture_psql_exit'));});
  });
  psql.stdin.write('BEGIN ISOLATION LEVEL REPEATABLE READ; LOCK TABLE '+tables.map(name=>'public."'+name+'"').join(',')+' IN SHARE MODE; '+sql+'\n\\echo '+marker+'\n');
  const facts=await response;check(facts?.shareLocks===6&&/^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+$/.test(facts?.snapshotId),'fixture_psql_snapshot_invalid');
  let blocked=false;try{await writer.query("INSERT INTO public.topics(name) VALUES ('fixture-blocked-psql')");}catch(error){blocked=error?.code==='55P03';}
  check(blocked,'fixture_psql_writer_not_blocked');
  const finished=new Promise((resolve,reject)=>{psql.once('exit',code=>code===0?resolve():reject(new Error('fixture_psql_exit')));});
  psql.stdin.end('ROLLBACK;\n\\q\n');await finished;psql=undefined;
}
async function schemaProbeFixture(){
  const schema=await import('../src/lib/workbench/private-release-schema.ts');
  const inventory=await import('../src/lib/workbench/private-release-production-inventory.ts');
  const firstPrivate=schema.privateReleaseDDL.findIndex(value=>value.includes('CREATE TABLE IF NOT EXISTS wb_users'));
  check(firstPrivate>0,'fixture_schema_setup_invalid');
  for(const ddl of schema.privateReleaseDDL.slice(0,firstPrivate))await admin.query(ddl);
  const tx={query:async(sql,parameters)=>({rows:(await admin.query(sql,parameters)).rows})};
  const settings=async()=>{await admin.query("SET LOCAL TIME ZONE 'UTC'");await admin.query("SET LOCAL DateStyle='ISO,YMD'");await admin.query('SET LOCAL extra_float_digits=3');};
  await admin.query('BEGIN ISOLATION LEVEL SERIALIZABLE');let before,after;
  try{
    await settings();await admin.query('LOCK TABLE '+tables.map(name=>'public."'+name+'"').join(',')+' IN ACCESS EXCLUSIVE MODE');
    before=await inventory.inspectProductionReleaseInventory(tx,'reader6');
    await admin.query("SET LOCAL search_path='public'");await schema.preparePrivateReleaseSchema(tx);
    await admin.query("SET LOCAL search_path='pg_catalog','public'");
    after=await inventory.inspectProductionReleaseInventory(tx,'workbench22',before.tables);
    check(after.publicProjectionSha256===before.publicProjectionSha256&&after.sequenceStateSha256===before.sequenceStateSha256
      &&after.receipts.filter(item=>!tables.includes(item.name)).every(item=>item.rowCount===0),'fixture_schema_projection_changed');
  }finally{await admin.query('ROLLBACK');}
  await admin.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try{
    await settings();const observed=await inventory.inspectProductionReleaseInventory(tx,'reader6');
    check(JSON.stringify(observed.stamp)===JSON.stringify(before.stamp)&&observed.publicProjectionSha256===before.publicProjectionSha256
      &&observed.sequenceStateSha256===before.sequenceStateSha256,'fixture_schema_rollback_changed');
    check(/^[a-f0-9]{64}$/.test(after.stamp.schemaSha256)&&/^[a-f0-9]{64}$/.test(inventory.productionPreparePlanSha256(before,after.stamp.schemaSha256)),'fixture_schema_digest_invalid');
  }finally{await admin.query('ROLLBACK');}
  process.stdout.write(JSON.stringify({ok:true,postgres:'16',schemaDigestMeasured:true,probeRolledBack:true,
    publicProjectionAndSequencesPreserved:true,productionTouched:false,nativeGateEndToEnd:false})+'\n');
}
async function main(){
  check(process.argv.slice(2).length===1&&['--run','--schema-probe'].includes(process.argv[2]),'explicit_run_required');
  creationAttempted=true;
  const created=(await docker(['run','--detach','--name',name,'--label',label,
    '--tmpfs','/var/lib/postgresql/data:rw,nosuid,nodev,size=128m',
    '--publish','127.0.0.1::5432','--env','POSTGRES_DB=reader','--env','POSTGRES_USER=reader',
    '--env','POSTGRES_PASSWORD='+password,'postgres:16-alpine'])).trim();
  check(/^[a-f0-9]{64}$/.test(created),'fixture_creation_invalid');containerId=created;
  const detail=await identity(),port=Number(detail.NetworkSettings?.Ports?.['5432/tcp']?.[0]?.HostPort);
  check(detail.NetworkSettings?.Ports?.['5432/tcp']?.[0]?.HostIp==='127.0.0.1'&&Number.isInteger(port)&&port>0&&port<=65535,'fixture_port_invalid');
  const deadline=Date.now()+90_000;
  while(!admin){if(Date.now()>deadline)fail('fixture_start_timeout');try{admin=await connect('reader',port);}catch{await sleep(500);}}
  const version=await admin.query("SELECT current_setting('server_version_num')::int AS version");check(version.rows[0].version>=160000&&version.rows[0].version<170000,'fixture_wrong_version');
  if(process.argv[2]==='--schema-probe'){await schemaProbeFixture();return;}
  for(const table of tables)await admin.query('CREATE TABLE public."'+table+'" (id SERIAL PRIMARY KEY,name text NOT NULL)');
  await admin.query("INSERT INTO public.topics(name) VALUES ('fixture-before')");
  await admin.query('GRANT SELECT ON public.topics TO PUBLIC');
  await admin.query('GRANT USAGE ON SEQUENCE public.topics_id_seq TO PUBLIC');
  await admin.query('GRANT CREATE ON SCHEMA public TO PUBLIC');
  await admin.query('CREATE DATABASE reader_fixture_restore');
  holder=await connect('reader',port);await holder.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await holder.query('LOCK TABLE '+tables.map(name=>'public."'+name+'"').join(',')+' IN SHARE MODE');
  // Exercise the exact source-holder query, including its cluster-role and
  // database-ACL checks. This only reads this script's disposable PG server.
  const querySource="import sys,types;sys.modules['fcntl']=types.ModuleType('fcntl');sys.path.insert(0,'scripts');import host_reader_source_freeze as f;print(f._query(True))";
  const sql=(await exec('python',['-B','-c',querySource],{windowsHide:true,timeout:10_000,maxBuffer:65536})).stdout;
  const facts=(await holder.query(sql)).rows[0]?.json_build_object;
  check(facts&&facts.serverVersion>=160000&&facts.serverVersion<170000&&facts.unsupportedRoles===0
    &&facts.readerRoleProblem===false&&facts.readerMemberships===0&&facts.databaseAclProblem===false&&facts.roleSettings===0
    &&facts.otherRelations===0&&facts.unsupportedRelations===0&&facts.largeObjects===0&&facts.shareLocks===6,'fixture_source_query_refused');
  const backend=facts.backendPid,snapshot=facts.snapshotId;
  check(Number.isInteger(backend)&&/^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+$/.test(snapshot),'fixture_snapshot_invalid');
  await liveLock(holder,backend);
  writer=await connect('reader',port);await writer.query("SET lock_timeout='300ms'");
  let rejected=false;try{await writer.query("INSERT INTO public.topics(name) VALUES ('fixture-blocked')");}catch(error){rejected=error?.code==='55P03';}
  check(rejected,'fixture_writer_not_blocked');
  const dump=await docker(['exec','--user','postgres',containerId,'/usr/local/bin/pg_dump','-h','/var/run/postgresql',
    '-U','reader','-d','reader','-Fc','--snapshot='+snapshot],{encoding:'buffer'});
  check(Buffer.isBuffer(dump)&&dump.subarray(0,5).toString('ascii')==='PGDMP','fixture_dump_invalid');
  await liveLock(holder,backend);
  await dockerInput(['exec','--interactive','--user','postgres',containerId,'/usr/local/bin/pg_restore','--exit-on-error',
    '--single-transaction','-U','reader','-d','reader_fixture_restore'],dump);
  restored=await connect('reader_fixture_restore',port);
  const rows=await restored.query('SELECT name FROM public.topics ORDER BY id');
  check(rows.rows.length===1&&rows.rows[0].name==='fixture-before','fixture_dump_not_consistent');
  const privileges=await restored.query("SELECT pg_get_userbyid(c.relowner) AS owner,coalesce(bool_or(a.grantee=0 AND a.privilege_type='SELECT'),false) AS public_select FROM pg_catalog.pg_class c LEFT JOIN LATERAL pg_catalog.aclexplode(c.relacl) a ON true WHERE c.oid='public.topics'::regclass GROUP BY c.relowner");
  check(privileges.rows[0]?.owner==='reader'&&privileges.rows[0]?.public_select===true,'fixture_acl_not_preserved');
  const sequenceAcl=await restored.query("SELECT coalesce(bool_or(a.grantee=0 AND a.privilege_type='USAGE'),false) AS public_usage FROM pg_catalog.pg_class c LEFT JOIN LATERAL pg_catalog.aclexplode(c.relacl) a ON true WHERE c.oid='public.topics_id_seq'::regclass");
  const schemaAcl=await restored.query("SELECT coalesce(bool_or(a.grantee=0 AND a.privilege_type='CREATE'),false) AS public_create FROM pg_catalog.pg_namespace n LEFT JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a ON true WHERE n.nspname='public'");
  check(sequenceAcl.rows[0]?.public_usage===true&&schemaAcl.rows[0]?.public_create===true,'fixture_sequence_or_schema_acl_not_preserved');
  await holder.end();let refused=false;try{await liveLock(holder,backend);}catch{refused=true;}
  check(refused,'dead_holder_not_refused');holder=undefined;
  await psqlProtocol(sql);
  process.stdout.write(JSON.stringify({ok:true,postgres:'16',shareLockBlockedWriter:true,snapshotDumpRestored:true,
    disconnectedLockCheckRefused:true,tableSequenceSchemaAclPreserved:true,psqlLockProtocol:true,productionTouched:false,nativeGateEndToEnd:false})+'\n');
}
async function finish(){
  if(psql){psql.kill();psql=undefined;}
  for(const client of [restored,writer,holder,admin])if(client)await client.end().catch(()=>{});
  if(containerId){
    // Docker removal is limited to the exact freshly created ID, reviewed name,
    // random fixture label, image and tmpfs configuration. No volume is removed.
    await identity();await docker(['container','rm','--force',containerId]);
  }
}
try{await main();}catch(error){process.stderr.write(JSON.stringify({ok:false,code:typeof error?.code==='string'?error.code:'fixture_failed',...(creationAttempted&&!containerId?{possibleFixtureName:name}:{})})+'\n');process.exitCode=1;}
finally{try{await finish();}catch{process.stderr.write('Fixture cleanup requires review; no other resources were removed.\n');process.exitCode=1;}}
