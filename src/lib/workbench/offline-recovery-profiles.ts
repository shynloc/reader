import {createHash} from 'node:crypto';
import {privateReleaseSourceProfiles} from './private-release-schema';
import type {PrivateMigrationSourceSchema} from './private-migration-packet';

export type OfflineRecoverySchemaProfile='pglite18-15'|'pglite18-18'|'pglite18-21'|'pglite18-22';
function frozen<T>(value:T):T{if(value&&typeof value==='object'){Object.freeze(value);for(const child of Object.values(value))frozen(child);}return value;}
/** Independently fixed application catalog data. Never accepts a schema from the recovery input.
 * The four shapes are regenerated and compared with fresh trusted DDL in the fixture tests. */
function subset(size:15|18):PrivateMigrationSourceSchema{
  const full=privateReleaseSourceProfiles.find(item=>item.tables.length===22);if(!full)throw new Error('Offline recovery schema unavailable.');
  const value=structuredClone(full),omitted=value.tables.slice(size).map(table=>table.name),names=new Set(omitted);
  value.tables=value.tables.slice(0,size);value.schemaObjects=value.schemaObjects.filter(object=>!names.has(object.table)&&object.kind!=='trigger'&&object.kind!=='function');
  value.optionalTablesAbsent=omitted;value.schemaSha256=createHash('sha256').update(JSON.stringify({tables:value.tables,sequences:value.sequences.map(({lastValue,isCalled,...definition})=>definition),schemaObjects:value.schemaObjects,optionalTablesAbsent:value.optionalTablesAbsent})).digest('hex');return frozen(value);
}
const values:Readonly<Record<OfflineRecoverySchemaProfile,PrivateMigrationSourceSchema>>=Object.freeze({
  'pglite18-15':subset(15),'pglite18-18':subset(18),
  'pglite18-21':privateReleaseSourceProfiles.find(item=>item.tables.length===21)!,
  'pglite18-22':privateReleaseSourceProfiles.find(item=>item.tables.length===22)!,
});
export function offlineRecoverySourceProfile(name:OfflineRecoverySchemaProfile):PrivateMigrationSourceSchema{
  if(!Object.hasOwn(values,name))throw new Error('Offline recovery schema unavailable.');return values[name];
}
