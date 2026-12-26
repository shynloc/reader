import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import net from 'node:net';
import pg from 'pg';
import {compareSyntheticQuiescenceSamples,fixedQuiescenceDiagnosticQueries as queries,sampleSyntheticQuiescenceDatabase} from '../scripts/production-quiescence-diagnostics.mjs';

const run=promisify(execFile);
async function freePort(){const server=net.createServer();await new Promise<void>((yes,no)=>server.once('error',no).listen(0,'127.0.0.1',yes));const port=(server.address() as net.AddressInfo).port;await new Promise<void>((yes,no)=>server.close(error=>error?no(error):yes()));return port;}

// Explicit opt-in avoids creating a native fixture during normal application tests.
// Its nonce-marked data directory and fake password are retained under ignored var/.
test('fixed diagnostic queries behave on isolated native PG16 with NOINHERIT and sequence changes',{skip:process.env.READER_RUN_NATIVE_QUIESCENCE_TEST!=='1',timeout:240000},async()=>{
  const binary=resolve('var/pg16-portable/runtime-16.15-5/pgsql/bin');assert.ok(existsSync(join(binary,'initdb.exe'))&&existsSync(join(binary,'pg_ctl.exe')));await mkdir(resolve('var'),{recursive:true});const root=await mkdtemp(resolve('var','quiescence-native-fixture-')),data=join(root,'pgdata'),password=randomBytes(32).toString('hex'),pwFile=join(root,'password'),port=await freePort();await writeFile(join(root,'.synthetic-fixture'),randomBytes(16).toString('hex')+'\n',{flag:'wx'});await writeFile(pwFile,password+'\n',{flag:'wx',mode:0o600});let started=false;let admin:pg.Client|undefined,reader:pg.Client|undefined,other:pg.Client|undefined;
  try{
    await run(join(binary,'initdb.exe'),['-D',data,'-U','postgres','--auth=scram-sha-256','--pwfile='+pwFile,'--encoding=UTF8','--no-locale'],{windowsHide:true,timeout:120000,maxBuffer:1024*1024});await run(join(binary,'pg_ctl.exe'),['-D',data,'-l',join(root,'postgres.log'),'-o','-h 127.0.0.1 -p '+port+' -F -c shared_buffers=16MB -c max_connections=10','-w','start'],{windowsHide:true,timeout:60000,maxBuffer:1024*1024});started=true;
    const connect=async(user:string,database:string)=>{const c=new pg.Client({host:'127.0.0.1',port,database,user,password,options:' ',connectionTimeoutMillis:5000,query_timeout:30000});await c.connect();return c;};admin=await connect('postgres','postgres');await admin.query("CREATE ROLE reader LOGIN NOINHERIT PASSWORD '"+password+"'");await admin.query('GRANT pg_read_all_stats TO reader');await admin.query('CREATE DATABASE reader OWNER reader');
    await admin.end();admin=await connect('postgres','reader');await admin.query('GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO reader');for(const entry of queries.sequences)await admin.query('CREATE SEQUENCE public."'+entry.name+'"');await admin.query('GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO reader');reader=await connect('reader','reader');
    const flags=await reader.query("SELECT pg_has_role(current_user,'pg_read_all_stats','MEMBER') AS member,pg_has_role(current_user,'pg_read_all_stats','USAGE') AS effective");assert.equal(flags.rows[0].member,true);assert.equal(flags.rows[0].effective,false);
    const query=async(sql:string)=>({rows:(await reader!.query(sql)).rows});const noPrivilege=await sampleSyntheticQuiescenceDatabase(query);assert.equal(noPrivilege.visibility,'insufficient');assert.equal(noPrivilege.sessions,null);
    await reader.end();reader=undefined;await admin.query('REVOKE pg_read_all_stats FROM reader');await admin.query('ALTER ROLE reader INHERIT');await admin.query('GRANT pg_read_all_stats TO reader');reader=await connect('reader','reader');const capture=async()=>{await reader!.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');try{const result=await sampleSyntheticQuiescenceDatabase(query);await reader!.query('COMMIT');return result;}catch(error){await reader!.query('ROLLBACK');throw error;}};
    const first=await capture();assert.equal(first.visibility,'full-statistics-role');assert.ok(first.sessions);assert.equal(first.sessions.reader_other_sessions,'1','the fixture administrator is another visible reader database client');await admin.end();admin=await connect('postgres','postgres');const clear=await capture();assert.ok(clear.sessions);assert.equal(clear.sessions.reader_other_sessions,'0');other=await connect('reader','reader');await other.query("SELECT nextval('public.topics_id_seq')");const changed=await capture(),report=compareSyntheticQuiescenceSamples({before:clear,after:changed,webStopped:true,cronPaused:true,writerProcessesStopped:true,gateEnforced:true});assert.ok(report.reasons.includes('other_or_unknown_client_sessions'));assert.ok(report.reasons.includes('sequences_changed_or_unavailable'));assert.equal(report.writerQuiescenceVerified,false);assert.equal(report.productionReleaseReady,false);assert.equal(clear.identity.server_version,'160015');
  }finally{for(const client of [other,reader,admin])if(client)try{await client.end();}catch{}if(started)await run(join(binary,'pg_ctl.exe'),['-D',data,'-m','fast','-w','stop'],{windowsHide:true,timeout:60000,maxBuffer:1024*1024});}
});
