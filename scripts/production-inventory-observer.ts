/** Fixed, read-only clone inventory worker. It never accepts SQL, host, paths,
 * env configuration or a callback. A trusted host pins the running image and
 * supplies only expected PG identity and schema stage on stdin. */
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import pg from 'pg';
import {inspectProductionReleaseInventory} from '../src/lib/workbench/private-release-production-inventory';
import {inspectProductionBackend} from '../src/lib/workbench/private-release-production-target';

const SECRET='/run/reader-production-secrets/database',MAX=4096;
function check(value:unknown):asserts value{if(!value)throw new Error('clone_inventory_refused');}
async function* lines(){let data='';for await(const chunk of process.stdin){data+=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(chunk));check(Buffer.byteLength(data)<=MAX);for(;;){const end=data.indexOf('\n');if(end<0)break;const line=data.slice(0,end);data=data.slice(end+1);yield line;}}check(!data);}
async function password(){
  check(process.platform==='linux'&&typeof process.getuid==='function'&&process.getuid()===100);
  const path=await lstat(SECRET,{bigint:true});check(path.isFile()&&!path.isSymbolicLink()&&path.nlink===1n&&path.uid===100n&&(path.mode&0o777n)===0o600n&&path.size>0n&&path.size<=30002n&&await realpath(SECRET)===SECRET);
  const h=await open(SECRET,constants.O_RDONLY|constants.O_NOFOLLOW);let bytes:Buffer|undefined;
  try{const a=await h.stat({bigint:true});check(a.dev===path.dev&&a.ino===path.ino&&a.size===path.size&&a.mtimeNs===path.mtimeNs&&a.ctimeNs===path.ctimeNs);bytes=await h.readFile();const b=await h.stat({bigint:true}),c=await lstat(SECRET,{bigint:true});check(b.dev===a.dev&&b.ino===a.ino&&b.size===a.size&&b.mtimeNs===a.mtimeNs&&b.ctimeNs===a.ctimeNs&&c.dev===a.dev&&c.ino===a.ino&&c.mtimeNs===a.mtimeNs&&c.ctimeNs===a.ctimeNs);let value=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(value.endsWith('\n'))value=value.slice(0,-1);if(value.endsWith('\r'))value=value.slice(0,-1);check(value.length>0&&value.length<=1000&&!/[\r\n\0]/.test(value));return value;}finally{bytes?.fill(0);await h.close();}
}
async function main(){
  check(process.argv.length===2);const incoming=lines(),first=await incoming.next();check(!first.done);const expected=JSON.parse(first.value) as Record<string,unknown>,keys=['databaseOid','systemIdentifier','serverVersion','postmasterStartEpochMicros','schemaStage'];
  check(expected&&Object.keys(expected).length===keys.length&&keys.every(key=>Object.hasOwn(expected,key))&&['reader6','workbench22'].includes(String(expected.schemaStage))&&keys.slice(0,4).every(key=>typeof expected[key]==='string'&&/^[1-9]\d{0,19}$/.test(String(expected[key])))&&/^16\d{4}$/.test(String(expected.serverVersion)));
  // Host inspects this running container and its exclusive network membership
  // before sending GO. The password and database are untouched until then.
  process.stdout.write('{"format":"reader-clone-inventory-ready/1"}\n');const second=await incoming.next();check(!second.done&&second.value==='GO');
  const client=new pg.Client({host:'postgres',port:5432,database:'reader',user:'reader',password:await password(),ssl:false,options:' ',client_encoding:'UTF8',application_name:'reader-clone-inventory-observer',connectionTimeoutMillis:5000,query_timeout:30000,statement_timeout:30000});
  try{await client.connect();await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try{
      await client.query("SET LOCAL TimeZone='UTC'; SET LOCAL DateStyle='ISO, YMD'; SET LOCAL extra_float_digits=3");
      const tx={query:async(sql:string,parameters?:unknown[])=>({rows:(await client.query(sql,parameters)).rows})};
      const checkIdentity=async()=>{const [r]=(await tx.query("SELECT current_database() AS name,current_user AS role,(SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()) AS oid,(pg_catalog.pg_control_system()).system_identifier::text AS system_id,pg_catalog.current_setting('server_version_num') AS version")).rows;const backend=await inspectProductionBackend(tx);check(r?.name==='reader'&&r.role==='reader'&&r.oid===expected.databaseOid&&r.system_id===expected.systemIdentifier&&r.version===expected.serverVersion&&backend.postmasterStartEpochMicros===expected.postmasterStartEpochMicros);return backend;};
      const before=await checkIdentity(),result=await inspectProductionReleaseInventory(tx,expected.schemaStage as 'reader6'|'workbench22'),after=await checkIdentity();
      check(JSON.stringify(before)===JSON.stringify(after));await client.query('COMMIT');
      process.stdout.write(JSON.stringify({format:'reader-clone-inventory-observation/1',databaseOid:expected.databaseOid,systemIdentifier:expected.systemIdentifier,serverVersion:expected.serverVersion,postmasterStartEpochMicros:expected.postmasterStartEpochMicros,backend:before,stamp:result.stamp,publicProjectionSha256:result.publicProjectionSha256,sequenceStateSha256:result.sequenceStateSha256})+'\n');
      // Remain attached until the controller has checked the live gate and
      // explicitly releases us. This avoids racing network-detach inspection.
      const last=await incoming.next();check(!last.done&&last.value==='STOP');process.stdin.destroy();
    }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
  }finally{await client.end().catch(()=>{});}
}
main().catch(()=>{process.stderr.write('{"ok":false,"code":"clone_inventory_refused"}\n');process.exitCode=1;});
