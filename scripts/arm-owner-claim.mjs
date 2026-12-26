#!/usr/bin/env node
// Run only after the migrated data has been independently verified, before the
// new site accepts traffic. The claim code is received through FD 3, never an
// argument, environment variable, database plaintext, URL, or log.
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import pg from 'pg';

const prefix='reader-owner-claim-v1:';
const digest=code=>createHash('sha256').update('reader-owner-claim-v1\0').update(code).digest('hex');
const requireValue=(condition,code)=>{if(!condition)throw new Error(code);};

async function assertDatabase(client,databaseOid,systemIdentifier){
  const database=await client.query('SELECT oid::text AS oid FROM pg_database WHERE datname=current_database()');
  const system=await client.query('SELECT system_identifier::text AS id FROM pg_control_system()');
  requireValue(database.rows.length===1&&database.rows[0].oid===databaseOid&&system.rows.length===1&&system.rows[0].id===systemIdentifier,'database_identity_mismatch');
}

export async function armOwnerClaim(client,{ownerId,databaseOid,systemIdentifier,code}){
  requireValue(typeof ownerId==='string'&&ownerId.length>0&&ownerId.length<=128,'invalid_owner_identity');
  requireValue(/^[0-9]+$/.test(databaseOid)&&/^[0-9]+$/.test(systemIdentifier),'invalid_database_identity');
  requireValue(typeof code==='string'&&/^[A-Za-z0-9_-]{43}$/.test(code),'invalid_claim_code');
  await client.query('BEGIN');
  try{
    await assertDatabase(client,databaseOid,systemIdentifier);
    const users=await client.query('SELECT id,name,password_hash FROM wb_users FOR UPDATE');
    requireValue(users.rows.length===1&&users.rows[0].id===ownerId,'owner_identity_mismatch');
    requireValue(typeof users.rows[0].password_hash==='string'&&!users.rows[0].password_hash.startsWith(prefix),'claim_already_pending');
    await client.query('UPDATE wb_users SET password_hash=$1 WHERE id=$2',[prefix+digest(code),ownerId]);
    await client.query('DELETE FROM wb_sessions WHERE user_id=$1',[ownerId]);
    await client.query('INSERT INTO wb_audit(id,actor_id,actor_type,actor_name,action,resource_kind,resource_id,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)',[randomUUID(),ownerId,'owner',users.rows[0].name,'owner.reclaim_armed','','','{}']);
    await client.query('COMMIT');
    return {ok:true,ownerIdPreserved:true,priorSessionsRevoked:true};
  }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}
}

// For an interrupted activation, independently inspect the same target and
// same pre-existing code. This does not create, rotate or consume anything.
export async function observeOwnerClaim(client,{ownerId,databaseOid,systemIdentifier,code}){
  requireValue(typeof ownerId==='string'&&ownerId.length>0&&ownerId.length<=128&&/^[0-9]+$/.test(databaseOid)&&/^[0-9]+$/.test(systemIdentifier)&&typeof code==='string'&&/^[A-Za-z0-9_-]{43}$/.test(code),'invalid_observation');
  await client.query('BEGIN READ ONLY');
  try{
    await assertDatabase(client,databaseOid,systemIdentifier);
    const users=await client.query('SELECT id,password_hash FROM wb_users');
    const sessions=await client.query('SELECT count(*)::text AS count FROM wb_sessions WHERE user_id=$1',[ownerId]);
    const pending=users.rows.length===1&&users.rows[0].id===ownerId&&users.rows[0].password_hash===prefix+digest(code)&&sessions.rows[0]?.count==='0';
    await client.query('COMMIT');return {ok:true,pendingMatches:pending};
  }catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}
}

async function main(){
  const argv=process.argv.slice(2),observe=argv[0]==='--observe';if(observe)argv.shift();
  requireValue(argv.length===3,'expected_owner_database_oid_system_identifier');
  requireValue(!process.env.LOCAL_PGLITE_PATH&&!!process.env.DATABASE_URL,'production_database_required');
  const code=readFileSync(3,'utf8').trim();
  const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1});
  try{const client=await pool.connect();try{const options={ownerId:argv[0],databaseOid:argv[1],systemIdentifier:argv[2],code};const result=await (observe?observeOwnerClaim(client,options):armOwnerClaim(client,options));process.stdout.write(JSON.stringify(result)+'\n');}finally{client.release();}}finally{await pool.end();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{process.stderr.write('owner_claim_not_armed: '+(error instanceof Error&&/^[a-z_]+$/.test(error.message)?error.message:'operation_failed')+'\n');process.exitCode=1;});
