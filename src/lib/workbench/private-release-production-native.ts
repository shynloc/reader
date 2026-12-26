/** Native production I/O only. Test substitutes are installed outside the release bundle. */
import pg from 'pg';
import {ProductionReleaseTargetError} from './private-release-production-target-error';
import {lstat,readdir,realpath,readFile} from 'node:fs/promises';
import type {SourceSnapshotQuery} from './source-snapshot';

export type ProductionFixedConnection={host:'postgres';port:5432;database:'reader';user:'reader';password:string;ssl:false;options:' ';client_encoding:'UTF8';application_name:string;connectionTimeoutMillis:5000;query_timeout:30000;statement_timeout:30000};
export type ProductionConnection=SourceSnapshotQuery&{end:()=>Promise<void>};
export type ProductionMediaFacts={canonicalPath:string;directory:boolean;symlink:boolean;device:string;inode:string;uid:number;gid:number;mode:number;files:number;mountPoint:string;filesystem:string;readWrite:boolean};
export type ProductionTargetRuntime={connect:(options:ProductionFixedConnection)=>Promise<ProductionConnection>;inspectMedia:()=>Promise<ProductionMediaFacts>};
const MEDIA='/app/var/media';
export const nativeProductionTargetRuntime:Readonly<ProductionTargetRuntime>=Object.freeze({
  async connect(options){const client=new pg.Client(options);await client.connect();return {query:async(sql,params)=>({rows:(await client.query(sql,params)).rows}),end:()=>client.end()};},
  async inspectMedia(){if(process.platform!=='linux')throw new ProductionReleaseTargetError('production_target_changed');const stat=await lstat(MEDIA,{bigint:true}),mount=(await readFile('/proc/self/mountinfo','utf8')).split('\n').map(line=>line.split(' ')).find(parts=>parts[4]===MEDIA);if(!mount)throw new ProductionReleaseTargetError('production_target_changed');return {canonicalPath:await realpath(MEDIA),directory:stat.isDirectory(),symlink:stat.isSymbolicLink(),device:String(stat.dev),inode:String(stat.ino),uid:Number(stat.uid),gid:Number(stat.gid),mode:Number(stat.mode&0o777n),files:(await readdir(MEDIA)).length,mountPoint:mount[4],filesystem:mount[mount.indexOf('-')+1],readWrite:mount[5].split(',').includes('rw')};}
});
