import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import net from 'node:net';
import {PGlite} from '@electric-sql/pglite';
import pg from 'pg';

type DB={query:(sql:string,params?:unknown[])=>Promise<{rows: any[]}>};
type Transaction=<T>(fn:(tx:DB)=>Promise<T>)=>Promise<T>;
const schema=['CREATE TABLE fixture_lock (id TEXT PRIMARY KEY)','CREATE TABLE fixture_metric (id TEXT PRIMARY KEY, source TEXT, archived BOOLEAN NOT NULL DEFAULT false)'];
const lock=async(tx:DB)=>{await tx.query("INSERT INTO fixture_lock VALUES('metrics') ON CONFLICT DO NOTHING");await tx.query("SELECT id FROM fixture_lock WHERE id='metrics' FOR UPDATE");};
async function experiment(db:DB,transaction:Transaction){
  for(const sql of schema)await db.query(sql);
  const make=(id:string,source:string)=>transaction(async tx=>{await lock(tx);const found=await tx.query('SELECT id FROM fixture_metric WHERE source=$1 AND NOT archived ORDER BY id',[source]);if(found.rows.length)return 'conflict';await tx.query('INSERT INTO fixture_metric VALUES($1,$2,false)',[id,source]);return 'created';});
  for(const names of [['import','restore'],['restore','import'],['import','generic'],['generic','import']]){const source=names.join('-'),results=await Promise.all(names.map((name,i)=>make(`${source}-${i}`,source)));assert.deepEqual(results.sort(),['conflict','created']);}
  const before=(await db.query('SELECT id,source,archived FROM fixture_metric ORDER BY id')).rows;
  await assert.rejects(transaction(async tx=>{await lock(tx);await tx.query("INSERT INTO fixture_metric VALUES('rollback','rollback',false)");throw Error('fixture failure');}));assert.deepEqual((await db.query('SELECT id,source,archived FROM fixture_metric ORDER BY id')).rows,before);
  await make('old','old-source');const preview=(await db.query("SELECT id FROM fixture_metric WHERE source='new-source' AND NOT archived ORDER BY id")).rows;assert.equal(preview.length,0);
  const changed=await transaction(async tx=>{await lock(tx);await tx.query("UPDATE fixture_metric SET source='new-source' WHERE id='old'");return true;});assert.equal(changed,true);
  const recheck=await transaction(async tx=>{await lock(tx);return (await tx.query("SELECT id FROM fixture_metric WHERE source='new-source' AND NOT archived ORDER BY id")).rows;});assert.notDeepEqual(recheck,preview,'backup preview must detect changed source membership before restore');
  await transaction(async tx=>{await lock(tx);await tx.query("UPDATE fixture_metric SET archived=true WHERE id='old'");});assert.equal(await make('after-archive','new-source'),'created');
}
test('metric serialization protocol on isolated PGlite',async()=>{const db=new PGlite();await db.waitReady;try{await experiment(db as unknown as DB,fn=>db.transaction(tx=>fn(tx as unknown as DB)));}finally{await db.close();}});
const run=promisify(execFile);
async function freePort(){const server=net.createServer();await new Promise<void>((yes,no)=>server.once('error',no).listen(0,'127.0.0.1',yes));const port=(server.address() as net.AddressInfo).port;await new Promise<void>((yes,no)=>server.close(error=>error?no(error):yes()));return port;}
test('metric serialization protocol on an isolated native PostgreSQL cluster',{skip:process.env.READER_RUN_METRIC_NATIVE_PG!=='1',timeout:240000},async()=>{
  const binary=resolve('var/pg16-portable/runtime-16.15-5/pgsql/bin');assert.ok(existsSync(join(binary,'initdb.exe')));await mkdir(resolve('var'),{recursive:true});const root=await mkdtemp(resolve('var','metric-protocol-fixture-')),data=join(root,'pgdata'),password=randomBytes(32).toString('hex'),pwFile=join(root,'password'),port=await freePort();await writeFile(join(root,'.synthetic-fixture'),randomBytes(16).toString('hex')+'\n',{flag:'wx'});await writeFile(pwFile,password+'\n',{flag:'wx',mode:0o600});let started=false,pool:pg.Pool|undefined;
  try{await run(join(binary,'initdb.exe'),['-D',data,'-U','postgres','--auth=scram-sha-256','--pwfile='+pwFile,'--encoding=UTF8','--no-locale'],{windowsHide:true,timeout:120000,maxBuffer:1024*1024});await run(join(binary,'pg_ctl.exe'),['-D',data,'-l',join(root,'postgres.log'),'-o','-h 127.0.0.1 -p '+port+' -F -c shared_buffers=16MB -c max_connections=15','-w','start'],{windowsHide:true,timeout:60000,maxBuffer:1024*1024});started=true;pool=new pg.Pool({host:'127.0.0.1',port,user:'postgres',password,database:'postgres',max:10});const current=pool;await experiment(current as unknown as DB,async fn=>{const client=await current.connect();try{await client.query('BEGIN');const result=await fn(client as unknown as DB);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}});
  }finally{if(pool)await pool.end();if(started)await run(join(binary,'pg_ctl.exe'),['-D',data,'-m','fast','-w','stop'],{windowsHide:true,timeout:60000,maxBuffer:1024*1024});}
});
