import { statements } from '../src/lib/workbench/schema-sql.mjs';
let db;
if(process.env.LOCAL_PGLITE_PATH){
  const {PGlite}=await import('@electric-sql/pglite');db=new PGlite(process.env.LOCAL_PGLITE_PATH);await db.waitReady;
}else{
  if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL or LOCAL_PGLITE_PATH is required');
  const {default:pg}=await import('pg');db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();
}
try {await db.query('BEGIN');for(const sql of statements)await db.query(sql);await db.query('COMMIT');console.log('Workbench schema migration completed.');}
catch(error){try{await db.query('ROLLBACK');}catch{}console.error('Workbench schema migration failed.');process.exitCode=1;}
finally{await (db.close ? db.close() : db.end());}
