import { Pool, type PoolClient, type QueryResultRow } from "pg";
import {getAdoptedLocalFreezeRuntime,getCheckedLocalPGlitePath,LocalFreezeIntegrationError,runLocalFreezeOperation} from './workbench/freeze-integration';

const globalForPg = globalThis as unknown as { readerPool?: Pool };
const localState = globalThis as unknown as { readerEmbedded?: Promise<import('@electric-sql/pglite').PGlite>;readerEmbeddedPhysicalPath?:string;readerEmbeddedClose?:Promise<void>;readerEmbeddedFreezeInstance?:string };
async function embedded() {
  const physicalPath=await getCheckedLocalPGlitePath();
  if(localState.readerEmbedded&&localState.readerEmbeddedPhysicalPath&&localState.readerEmbeddedPhysicalPath!==physicalPath)throw new LocalFreezeIntegrationError('local_source_changed');
  if(localState.readerEmbeddedClose)throw new LocalFreezeIntegrationError('local_source_fenced');
  if (!localState.readerEmbedded) {
    localState.readerEmbeddedPhysicalPath=physicalPath;
    localState.readerEmbedded = import('@electric-sql/pglite').then(async ({ PGlite }) => {
      const db = new PGlite(physicalPath);
      await db.waitReady;
      try{localState.readerEmbeddedFreezeInstance=(await getAdoptedLocalFreezeRuntime()).status().source.instanceId;}
      catch(error){if(!(error instanceof LocalFreezeIntegrationError&&error.code==='local_tracking_not_adopted'&&process.env.WB_LOCAL_FREEZE_TRACKING!=='1'))throw error;}
      return db;
    });
  }
  return localState.readerEmbedded;
}

function getPool() {
  if (!globalForPg.readerPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is required");
    }
    globalForPg.readerPool = new Pool({
      connectionString,
      max: 10,
    });
  }
  return globalForPg.readerPool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
) {
  return runLocalFreezeOperation('database',async()=>{
  if (process.env.LOCAL_PGLITE_PATH) {
    const result = await (await embedded()).query<T>(text, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  }
  return getPool().query<T>(text, params);
  });
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  return runLocalFreezeOperation('database',async()=>{
  if (process.env.LOCAL_PGLITE_PATH) {
    return (await embedded()).transaction(async (tx) => {let active=true;try{return await fn({
      query: async (text: string, params?: unknown[]) => {
        if(!active)throw new LocalFreezeIntegrationError('local_transaction_closed');
        const result = await runLocalFreezeOperation('database',()=>{if(!active)throw new LocalFreezeIntegrationError('local_transaction_closed');return tx.query(text, params);});
        return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
      },
    } as unknown as PoolClient);}finally{active=false;}});
  }
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw e;
  } finally {
    client.release();
  }
  });
}

/** Server-internal G3 capability. It never calls embedded() or constructs a replacement. */
export async function closeExistingLocalFreezeDatabase():Promise<void>{
  const runtime=await getAdoptedLocalFreezeRuntime(),status=runtime.status();
  if(status.phase!=='closing'||!status.closeInvoked||Object.values(status.counts).some(count=>count!==0))throw new LocalFreezeIntegrationError('local_close_not_allowed');
  if(!localState.readerEmbedded||localState.readerEmbeddedFreezeInstance!==status.source.instanceId)throw new LocalFreezeIntegrationError('local_instance_missing');
  if(!localState.readerEmbeddedClose){const original=localState.readerEmbedded;localState.readerEmbeddedClose=(async()=>{const existing=await original;await existing.close();})();}
  return localState.readerEmbeddedClose;
}
