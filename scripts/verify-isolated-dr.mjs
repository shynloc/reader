/** Fixture-only disaster-recovery rehearsal. Never accepts a source DB URL or media directory. */
import {execFile as execFileCallback} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomBytes} from 'node:crypto';
import {lstat,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile,cp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createServer} from 'node:net';
import pg from 'pg';

const execFile=promisify(execFileCallback),repository=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const prefix='reader-dr-fixture-',marker='.reader-dr-fixture';
export const recoveryPlan={
  mode:'plan-only',touchesExistingDatabase:false,touchesExistingMedia:false,requires:'An explicit local PostgreSQL 16 binary directory; no Docker installation or service restart',
  steps:['Create a new temporary root and a loopback-only PG16 cluster with runtime-generated fixture credentials','Run actual Reader migrations twice, seed fixture-only Reader editions, workbench revisions/audit, encrypted connector, identity and original image','Dump the complete fixture database in custom format and copy/checksum the complete fixture media directory','Restore into a second empty database and separate media directory; compare every public table, sequence, file count and SHA-256','Verify fixture Owner password/session, Agent scope, encrypted credential and private original image; deliberately reject a wrong master key','Quarantine restored publish tasks before any worker starts; retain frozen snapshots; never call a platform','Stop only this script-created cluster; remove only its marked temporary tree (or --keep for inspection)'],
  notProven:['Production credentials, remote publication, production restore RPO/RTO','Real PG16 multi-process reader-sync/execution-budget/publication claim until a PG16 run is recorded'],
};

export function parseRecoveryOptions(args){
  const options={execute:false,keep:false,concurrency:false,pgBin:''};
  for(const arg of args){if(arg==='--execute')options.execute=true;else if(arg==='--keep')options.keep=true;else if(arg==='--concurrency')options.concurrency=true;else if(arg==='--plan'){}else if(arg.startsWith('--pg-bin='))options.pgBin=arg.slice(9);else throw new Error('Only --plan, --execute, --keep, --concurrency and --pg-bin=<absolute PG16 bin directory> are accepted.');}
  if(options.execute&&(!options.pgBin||!isAbsolute(options.pgBin)))throw new Error('--execute requires an explicit absolute --pg-bin directory. No system service is used.');
  return options;
}

export async function mediaManifest(root){
  const entries=[];
  async function walk(folder,prefixPath=''){
    const info=await lstat(folder);if(!info.isDirectory()||info.isSymbolicLink())throw new Error('Fixture media must be a real directory.');
    for(const name of (await readdir(folder)).sort()){
      const file=join(folder,name),relative=prefixPath?prefixPath+'/'+name:name,stat=await lstat(file);
      if(stat.isSymbolicLink())throw new Error('Symlinks are not admitted to the fixture media backup.');
      if(stat.isDirectory())await walk(file,relative);
      else if(stat.isFile()){const bytes=await readFile(file);entries.push({path:relative,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
      else throw new Error('Non-regular media files are not admitted.');
    }
  }
  await walk(root);return entries;
}

export async function assertFixtureRoot(root){
  const actual=await realpath(root),temporary=await realpath(tmpdir());
  if(dirname(actual).toLowerCase()!==temporary.toLowerCase()||!basename(actual).startsWith(prefix))throw new Error('Refusing a directory outside this rehearsal temporary root.');
  const stat=await lstat(join(actual,marker));if(!stat.isFile()||stat.isSymbolicLink()||(await readFile(join(actual,marker),'utf8'))!=='reader-dr-fixture-v1\n')throw new Error('Missing fixture marker; refusing cleanup.');
  return actual;
}

async function unusedPort(){const server=createServer();await new Promise((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',yes);});const port=server.address().port;await new Promise((yes,no)=>server.close(error=>error?no(error):yes()));return port;}
async function run(file,args,env,timeout=60_000){
  try{return (await execFile(file,args,{cwd:repository,env,timeout,maxBuffer:8_000_000,windowsHide:true})).stdout.trim();}
  catch(error){
    let phase='';
    for(const line of String(error.stderr||'').split(/\r?\n/)){try{const result=JSON.parse(line);if(result.ok===false&&['fixture_guard','fixture_schema','reader_sync_race','article_ingestion_identity_race','execution_budget_race','publication_fixture','publication_task_claim_race','publication_native_guard_race'].includes(result.phase))phase=' phase='+result.phase;}catch{}}
    throw new Error('Fixture command '+basename(file)+' failed or timed out ('+String(error.code||'command_failed')+').'+phase+' Credentials and raw output are intentionally omitted.');
  }
}
async function client(url,operation){const connection=new pg.Client({connectionString:url,connectionTimeoutMillis:5000,statement_timeout:10000});await connection.connect();try{return await operation(connection);}finally{await connection.end();}}

export async function executeRecovery(options){
  if(!options.execute||!options.pgBin||!isAbsolute(options.pgBin))throw new Error('Explicit execution and an absolute PG16 binary directory are required.');
  const binary=name=>join(options.pgBin,name+(process.platform==='win32'?'.exe':''));
  const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('PG')&&!['DATABASE_URL','LOCAL_PGLITE_PATH','WB_MEDIA_DIR','WB_MASTER_KEY','WB_SETUP_TOKEN','ADMIN_TOKEN'].includes(key)));
  const versions={};for(const name of ['postgres','initdb','pg_ctl','pg_dump','pg_restore']){versions[name]=await run(binary(name),['--version'],cleanEnv,5000);if(!/\(PostgreSQL\) 16\./.test(versions[name]))throw new Error('All fixture tools must be PostgreSQL 16: '+name);}
  const root=await realpath(await mkdtemp(join(tmpdir(),prefix)));await writeFile(join(root,marker),'reader-dr-fixture-v1\n',{mode:0o600,flag:'wx'});await assertFixtureRoot(root);
  const data=join(root,'cluster'),passwordFile=join(root,'fixture-password'),password=randomBytes(32).toString('hex'),masterKey=randomBytes(32).toString('hex'),port=await unusedPort();
  const auth={...cleanEnv,PGPASSWORD:password,PGHOST:'127.0.0.1',PGPORT:String(port),PGUSER:'reader_dr_fixture',PGDATABASE:'reader_dr_source',PGTZ:'UTC'};
  const sourceUrl='postgresql://reader_dr_fixture:'+password+'@127.0.0.1:'+port+'/reader_dr_source',targetUrl=sourceUrl.replace('/reader_dr_source','/reader_dr_restore');
  const fixtureEnv={...auth,DATABASE_URL:sourceUrl,LOCAL_PGLITE_PATH:'',WB_MEDIA_DIR:join(root,'source-media'),WB_MASTER_KEY:masterKey,DR_FIXTURE_ROOT:root,DR_FIXTURE_SECRET:randomBytes(32).toString('hex'),DR_FIXTURE_PASSWORD:randomBytes(24).toString('hex'),DR_FIXTURE_SESSION:randomBytes(24).toString('hex'),DR_FIXTURE_AGENT:randomBytes(24).toString('hex')};
  let initialized=false,started=false,stopped=false,completed=false;
  try{
    await writeFile(passwordFile,password+'\n',{mode:0o600,flag:'wx'});
    await run(binary('initdb'),['-D',data,'-U','reader_dr_fixture','--auth-host=scram-sha-256','--auth-local=trust','--encoding=UTF8','--locale=C','--pwfile='+passwordFile],cleanEnv);initialized=true;
    await rm(passwordFile);await run(binary('pg_ctl'),['-D',data,'-l',join(root,'postgres.log'),'-o','-h 127.0.0.1 -p '+port,'-w','-t','15','start'],auth,20_000);started=true;
    const version=await client(sourceUrl.replace('/reader_dr_source','/postgres'),async connection=>{const result=await connection.query("SELECT current_setting('server_version_num')::int AS version");if(result.rows[0].version<160000||result.rows[0].version>=170000)throw new Error('The fixture server is not PostgreSQL 16.');await connection.query('CREATE DATABASE reader_dr_source');await connection.query('CREATE DATABASE reader_dr_restore');return result.rows[0].version;});
    await run(process.execPath,['scripts/migrate.mjs'],fixtureEnv);await run(process.execPath,['scripts/migrate.mjs'],fixtureEnv);
    const worker=async(mode,env=fixtureEnv)=>JSON.parse(await run(process.execPath,['--import','tsx','scripts/isolated-dr-fixture.ts',mode],env));
    const seeded=await worker('seed'),before=await worker('snapshot');
    const nativeTable=before.tables.find(table=>table.table==='wb_publication_draft_state');
    if(!nativeTable||nativeTable.count!==2)throw new Error('Native publication fences must exist in the source database before dumping.');
    await run(binary('pg_dump'),['--host=127.0.0.1','--port='+port,'--username=reader_dr_fixture','--dbname=reader_dr_source','--format=custom','--file='+join(root,'fixture.dump')],auth);
    await cp(fixtureEnv.WB_MEDIA_DIR,join(root,'backup-media'),{recursive:true,errorOnExist:true,force:false});
    const mediaBefore=await mediaManifest(fixtureEnv.WB_MEDIA_DIR),mediaBackup=await mediaManifest(join(root,'backup-media'));if(JSON.stringify(mediaBefore)!==JSON.stringify(mediaBackup))throw new Error('Fixture media backup checksum mismatch.');
    await run(binary('pg_restore'),['--host=127.0.0.1','--port='+port,'--username=reader_dr_fixture','--dbname=reader_dr_restore','--exit-on-error','--no-owner',join(root,'fixture.dump')],auth);
    const restoredEnv={...fixtureEnv,DATABASE_URL:targetUrl,WB_MEDIA_DIR:join(root,'restored-media')};await cp(join(root,'backup-media'),restoredEnv.WB_MEDIA_DIR,{recursive:true,errorOnExist:true,force:false});
    const after=await worker('snapshot',restoredEnv);if(JSON.stringify(before)!==JSON.stringify(after))throw new Error('Fixture full database fingerprint or sequence mismatch.');
    const mediaAfter=await mediaManifest(restoredEnv.WB_MEDIA_DIR);if(JSON.stringify(mediaBefore)!==JSON.stringify(mediaAfter))throw new Error('Restored fixture media checksum mismatch.');
    const verified=await worker('verify',restoredEnv),wrongKey=await worker('wrong-key',{...restoredEnv,WB_MASTER_KEY:randomBytes(32).toString('hex')}),quarantine=await worker('quarantine',restoredEnv);
    let concurrency;
    if(options.concurrency){
      await client(sourceUrl,connection=>connection.query('CREATE DATABASE reader_fixture_concurrency'));
      const concurrencyEnv={...fixtureEnv,DATABASE_URL:sourceUrl.replace('/reader_dr_source','/reader_fixture_concurrency'),WB_MEDIA_DIR:join(root,'concurrency-media'),WB_PG16_FIXTURE_ONLY:'1'};
      concurrency=JSON.parse(await run(process.execPath,['--import','tsx','scripts/verify-pg16-concurrency.ts'],concurrencyEnv,180_000));
    }
    const report={fixtureOnly:true,pg16ServerVersion:version,toolVersions:versions,migrationRuns:2,seeded,database:before,media:mediaAfter,verified,wrongKey,quarantine,productionDataUsed:false,platformCalls:0,multiProcessClaims:concurrency??'not exercised by this disaster-recovery script'};
    await writeFile(join(root,'report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});completed=true;return {...report,...(options.keep?{fixtureArtifacts:root}:{})};
  }finally{
    if(initialized){try{await run(binary('pg_ctl'),['-D',data,'-m','fast','-w','-t','10','stop'],auth,15_000);stopped=true;}catch{if(!started){try{await lstat(join(data,'postmaster.pid'));}catch{stopped=true;}}}}
    else stopped=true;
    if(stopped&&!options.keep){await assertFixtureRoot(root);await rm(root,{recursive:true,force:false});}
    if(!stopped)throw new Error('Only the fixture cluster may still be running at '+root+'. Stop it using this PG16 pg_ctl -D <fixture>/cluster; no host service was touched.');
    if(!completed&&options.keep)process.stderr.write('Failed fixture artifacts retained in '+root+'; these contain generated test credentials, no production data.\n');
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  (async()=>{const options=parseRecoveryOptions(process.argv.slice(2));console.log(JSON.stringify(options.execute?await executeRecovery(options):recoveryPlan,null,2));})()
    .catch(error=>{console.error(error instanceof Error?error.message:'Isolated rehearsal failed.');process.exitCode=1;});
}
