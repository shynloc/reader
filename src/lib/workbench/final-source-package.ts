import {createHash} from 'node:crypto';
import {verifyFinalFreezeReceipt,type FreezeFinalReceipt} from './freeze-store';
import type {SourceSnapshotArtifactSummary} from './source-snapshot-control';

const MAGIC=Buffer.from('RWBFP01\n'),INNER_MAGIC=Buffer.from('RWBSP01\n');
const HEADER_LIMIT=32*1024,ARCHIVE_LIMIT=1024*1024*1024,CHUNK_LIMIT=8*1024*1024;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/,SHA=/^[a-f0-9]{64}$/;
type Code='invalid_options'|'invalid_metadata'|'invalid_receipt'|'invalid_format'|'limit_exceeded'|'length_mismatch'|'cipher_hash_mismatch'|'cancelled'|'source_failed'|'sink_failed'|'cleanup_failed';
export class FinalSourcePackageError extends Error{constructor(readonly code:Code){super('Final source package did not complete ('+code+').');this.name='FinalSourcePackageError';}toJSON(){return {code:this.code};}}
function fail(code:Code):never{throw new FinalSourcePackageError(code);}
function check(value:unknown,code:Code='invalid_metadata'):asserts value{if(!value)fail(code);}
const cancelled=(signal?:AbortSignal)=>{if(signal?.aborted)fail('cancelled');};
function record(value:unknown,required:readonly string[],optional:readonly string[]=[]):asserts value is Record<string,unknown>{
  check(value&&typeof value==='object'&&!Array.isArray(value)&&[null,Object.prototype].includes(Object.getPrototypeOf(value)));
  const properties=Object.getOwnPropertyDescriptors(value);check(required.every(key=>Object.hasOwn(properties,key))&&Reflect.ownKeys(properties).every(key=>typeof key==='string'&&[...required,...optional].includes(key)&&properties[key].enumerable&&Object.hasOwn(properties[key],'value')));
}
const count=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>=0;
type Snapshot=Omit<SourceSnapshotArtifactSummary,'downloadUrl'>;
export type FinalSourcePackageHeader={format:'reader-final-source-package/1';receipt:FreezeFinalReceipt;snapshot:Snapshot};
export type FinalSourcePackageResult=FinalSourcePackageHeader&{receiptVerified:true;ciphertextVerified:true;sourceArchiveVerified:false};
type Options={source:AsyncIterable<Uint8Array>;masterKey:string;expectedSourceId:string;signal?:AbortSignal};
function iterable(value:unknown):asserts value is AsyncIterable<Uint8Array>{check(value&&typeof (value as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]==='function','invalid_options');}
function headerFor(value:unknown,masterKey:string,sourceId:string):FinalSourcePackageHeader{
  record(value,['format','receipt','snapshot']);check(value.format==='reader-final-source-package/1');
  check(typeof masterKey==='string'&&masterKey.length>=32&&masterKey.length<=30000&&typeof sourceId==='string'&&SHA.test(sourceId),'invalid_options');
  check(verifyFinalFreezeReceipt(value.receipt,{masterKey,sourceId}),'invalid_receipt');const receipt=value.receipt as FreezeFinalReceipt;
  const s=value.snapshot;record(s,['id','createdAt','mode','cutoverFrozen','sourceMediaInitialized','database','media','archive'],['downloadUrl']);
  check(typeof s.id==='string'&&UUID.test(s.id)&&typeof s.createdAt==='string'&&Number.isFinite(Date.parse(s.createdAt))&&new Date(s.createdAt).toISOString()===s.createdAt&&s.createdAt>=receipt.drainedAt&&s.createdAt<=receipt.closedAt&&s.mode==='rehearsal'&&s.cutoverFrozen===false&&typeof s.sourceMediaInitialized==='boolean');
  record(s.database,['tables','rows','schemaHash','dataHash']);record(s.media,['files','bytes','referenced','unreferenced']);record(s.archive,['bytes','cipherHash','plainHash','frames']);
  check(count(s.database.tables)&&s.database.tables>=15&&s.database.tables<=22&&count(s.database.rows)&&count(s.archive.bytes)&&s.archive.bytes>=28&&s.archive.bytes<=ARCHIVE_LIMIT&&count(s.archive.frames)&&s.archive.frames>0);
  check([s.media.files,s.media.bytes,s.media.referenced,s.media.unreferenced].every(count)&&s.media.files===Number(s.media.referenced)+Number(s.media.unreferenced));
  check([s.database.schemaHash,s.database.dataHash,s.archive.cipherHash,s.archive.plainHash].every(hash=>typeof hash==='string'&&SHA.test(hash)));
  check(receipt.snapshot.artifactId===s.id&&receipt.snapshot.cipherSha256===s.archive.cipherHash&&receipt.snapshot.plaintextSha256===s.archive.plainHash&&receipt.snapshot.databaseSha256===s.database.dataHash&&receipt.snapshot.schemaSha256===s.database.schemaHash,'invalid_receipt');
  if(s.downloadUrl!==undefined)check(s.downloadUrl==='/api/workbench/source-snapshots?id='+s.id);
  const snapshot:Snapshot={id:s.id,createdAt:s.createdAt,mode:'rehearsal',cutoverFrozen:false,sourceMediaInitialized:s.sourceMediaInitialized,database:{tables:s.database.tables,rows:s.database.rows,schemaHash:s.database.schemaHash as string,dataHash:s.database.dataHash as string},media:{files:s.media.files as number,bytes:s.media.bytes as number,referenced:s.media.referenced as number,unreferenced:s.media.unreferenced as number},archive:{bytes:s.archive.bytes,cipherHash:s.archive.cipherHash as string,plainHash:s.archive.plainHash as string,frames:s.archive.frames}};
  return {format:'reader-final-source-package/1',receipt:JSON.parse(JSON.stringify(receipt)) as FreezeFinalReceipt,snapshot};
}
function chunk(value:unknown):Buffer{check(value instanceof Uint8Array&&value.byteLength>0,'invalid_format');check(value.byteLength<=CHUNK_LIMIT,'limit_exceeded');return Buffer.from(value);}
type Metadata=Pick<Options,'masterKey'|'expectedSourceId'>&{receipt:FreezeFinalReceipt;snapshot:SourceSnapshotArtifactSummary};
function encodedHeader(options:Metadata){const header=headerFor({format:'reader-final-source-package/1',receipt:options.receipt,snapshot:options.snapshot},options.masterKey,options.expectedSourceId),json=Buffer.from(JSON.stringify(header));check(json.length<=HEADER_LIMIT,'limit_exceeded');const length=Buffer.alloc(4);length.writeUInt32BE(json.length);return {header,prefix:Buffer.concat([MAGIC,length,json])};}
/** Validates the complete public metadata before a native-download response is committed. */
export function finalSourcePackageLength(options:Metadata):number{const {header,prefix}=encodedHeader(options);return prefix.length+header.snapshot.archive.bytes;}

/** Keeps the final encrypted chunk until its length/hash and upstream EOF are verified.
 * The source remains the original RWBSP archive; no private rows or key enter the header. */
export async function* createFinalSourcePackage(options:Options&{receipt:FreezeFinalReceipt;snapshot:SourceSnapshotArtifactSummary}):AsyncGenerator<Uint8Array>{
  try{
    check(options,'invalid_options');iterable(options.source);cancelled(options.signal);const {header,prefix:encoded}=encodedHeader(options);yield encoded;
    const digest=createHash('sha256');let size=0,parts=0,prefix=Buffer.alloc(0),pending:Buffer|undefined;
    for await(const value of options.source){cancelled(options.signal);const bytes=chunk(value);if(++parts>2_000_000)fail('limit_exceeded');size+=bytes.length;check(size<=header.snapshot.archive.bytes,'length_mismatch');digest.update(bytes);if(prefix.length<8)prefix=Buffer.concat([prefix,bytes.subarray(0,8-prefix.length)]);if(pending)yield pending;pending=bytes;}
    cancelled(options.signal);check(size===header.snapshot.archive.bytes&&pending,'length_mismatch');check(prefix.equals(INNER_MAGIC),'invalid_format');check(digest.digest('hex')===header.snapshot.archive.cipherHash,'cipher_hash_mismatch');yield pending;cancelled(options.signal);
  }catch(error){throw error instanceof FinalSourcePackageError?new FinalSourcePackageError(error.code):new FinalSourcePackageError('source_failed');}
}

/** Stages encrypted chunks only; complete follows receipt, exact EOF, length and SHA checks.
 * Restore must separately authenticate/validate the inner archive with the packet verifier. */
export async function verifyFinalSourcePackage(options:Options&{sink:{write(bytes:Uint8Array):Promise<void>;complete(result:FinalSourcePackageResult):Promise<void>;abort():Promise<void>}}):Promise<FinalSourcePackageResult>{
  let iterator:AsyncIterator<Uint8Array>|undefined,finished=false,result:FinalSourcePackageResult|undefined,pendingError:FinalSourcePackageError|undefined;
  try{
    check(options&&options.sink&&['write','complete','abort'].every(key=>typeof options.sink[key as keyof typeof options.sink]==='function'),'invalid_options');iterable(options.source);cancelled(options.signal);iterator=options.source[Symbol.asyncIterator]();let buffer:Buffer=Buffer.alloc(0),offset=0,total=0,parts=0;
    async function more(){cancelled(options.signal);let next:IteratorResult<Uint8Array>;try{next=await iterator!.next();}catch{fail('source_failed');}cancelled(options.signal);if(next.done){finished=true;return false;}buffer=chunk(next.value);offset=0;total+=buffer.length;if(++parts>2_000_000||total>ARCHIVE_LIMIT+HEADER_LIMIT+12)fail('limit_exceeded');return true;}
    async function take(length:number){const bytes=Buffer.alloc(length);let written=0;while(written<length){if(offset===buffer.length)check(await more(),'length_mismatch');const size=Math.min(length-written,buffer.length-offset);buffer.copy(bytes,written,offset,offset+size);offset+=size;written+=size;}return bytes;}
    const prefix=await take(12);check(prefix.subarray(0,8).equals(MAGIC),'invalid_format');const size=prefix.readUInt32BE(8);check(size>0&&size<=HEADER_LIMIT,'limit_exceeded');let decoded:unknown;try{decoded=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await take(size)));}catch(error){if(error instanceof FinalSourcePackageError)throw error;fail('invalid_format');}
    const header=headerFor(decoded,options.masterKey,options.expectedSourceId),digest=createHash('sha256');let received=0,innerMagic=Buffer.alloc(0);
    while(received<header.snapshot.archive.bytes){if(offset===buffer.length)check(await more(),'length_mismatch');const count=Math.min(buffer.length-offset,header.snapshot.archive.bytes-received),bytes=Buffer.from(buffer.subarray(offset,offset+count));offset+=count;received+=count;digest.update(bytes);if(innerMagic.length<8)innerMagic=Buffer.concat([innerMagic,bytes.subarray(0,8-innerMagic.length)]);cancelled(options.signal);try{await options.sink.write(bytes);}catch{fail('sink_failed');}cancelled(options.signal);}
    check(offset===buffer.length&&!await more(),'length_mismatch');check(innerMagic.equals(INNER_MAGIC),'invalid_format');check(digest.digest('hex')===header.snapshot.archive.cipherHash,'cipher_hash_mismatch');cancelled(options.signal);
    result={...header,receiptVerified:true,ciphertextVerified:true,sourceArchiveVerified:false};try{await options.sink.complete(result);}catch{fail('sink_failed');}
  }catch(error){pendingError=error instanceof FinalSourcePackageError?new FinalSourcePackageError(error.code):new FinalSourcePackageError('invalid_options');}
  finally{if(iterator&&!finished)try{await iterator.return?.();}catch{pendingError||=new FinalSourcePackageError('cleanup_failed');}if(pendingError&&options?.sink&&typeof options.sink.abort==='function')try{await options.sink.abort();}catch{pendingError=new FinalSourcePackageError('cleanup_failed');}}
  if(pendingError)throw pendingError;check(result,'invalid_format');return result;
}
