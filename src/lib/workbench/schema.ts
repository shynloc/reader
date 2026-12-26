import { withTransaction } from '../db';
import { statements } from './schema-sql.mjs';
const state=globalThis as unknown as {wbSchemaPromise?:Promise<void>};
export async function ensureWorkbenchSchema():Promise<void>{
  if(!state.wbSchemaPromise){
    state.wbSchemaPromise=withTransaction(async client=>{for(const sql of statements)await client.query(sql);}).catch(error=>{state.wbSchemaPromise=undefined;throw error;});
  }
  return state.wbSchemaPromise;
}
