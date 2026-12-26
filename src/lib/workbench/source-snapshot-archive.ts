import {createCipheriv,createDecipheriv,createHash,hkdfSync,randomBytes,randomUUID,type DecipherGCM} from 'node:crypto';

const MAGIC=Buffer.from('RWBSP01\n'),TAG_BYTES=16,MAX_HEADER=2048;
const ID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const sourceSnapshotArchiveLimits={frameBytes:4*1024*1024,plaintextBytes:1024*1024*1024,frames:2_000_000} as const;
export class SourceSnapshotArchiveError extends Error{
  constructor(public code:'snapshot_archive_key_required'|'snapshot_archive_invalid'|'snapshot_archive_limit'|'snapshot_archive_io'|'snapshot_archive_closed'|'snapshot_archive_cancelled'){
    super('完整快照归档未能完成。');this.name='SourceSnapshotArchiveError';
  }
}
type Limits={frameBytes:number;plaintextBytes:number;frames:number};
export type SourceSnapshotArchiveHeader={version:1;id:string;createdAt:string;cipher:'AES-256-GCM';kdf:'HKDF-SHA256';salt:string;iv:string};
export type SourceSnapshotArchiveSummary={header:SourceSnapshotArchiveHeader;frames:number;plaintextBytes:number;plaintextSha256:string};
/** Byte writes must apply backpressure. abort removes only the caller's unpublished artifact. */
export type SourceSnapshotArchiveByteSink={write(bytes:Uint8Array):Promise<void>;abort():Promise<void>};
/** Frames remain untrusted until complete. A restore sink must stage/transactionally isolate writes. */
export type SourceSnapshotArchiveFrameSink={write(frame:Record<string,unknown>):Promise<void>;complete(summary:SourceSnapshotArchiveSummary):Promise<void>;abort():Promise<void>};
type Options={masterKey:string;limits?:Partial<Limits>;signal?:AbortSignal};
function fail(code:SourceSnapshotArchiveError['code']):never{throw new SourceSnapshotArchiveError(code);}
function limitsFor(input:Partial<Limits>={}){
  const result={...sourceSnapshotArchiveLimits,...input};
  for(const key of Object.keys(result) as Array<keyof Limits>)if(!Number.isSafeInteger(result[key])||result[key]<1||result[key]>sourceSnapshotArchiveLimits[key])fail('snapshot_archive_limit');
  return result;
}
function material(master:string,salt:Buffer){
  if(typeof master!=='string'||master.length<32||master.length>30000)fail('snapshot_archive_key_required');
  const seed=createHash('sha256').update(master).digest();
  try{return Buffer.from(hkdfSync('sha256',seed,salt,Buffer.from('reader-workbench:private-source-snapshot:v1'),32));}
  finally{seed.fill(0);}
}
function checkSignal(signal:AbortSignal|undefined){if(signal?.aborted)fail('snapshot_archive_cancelled');}
function knownError(error:unknown):SourceSnapshotArchiveError{return error instanceof SourceSnapshotArchiveError?error:new SourceSnapshotArchiveError('snapshot_archive_io');}
function checkJson(value:unknown,ancestors=new Set<object>(),depth=0):void{
  if(depth>32)fail('snapshot_archive_invalid');
  if(value===null||typeof value==='string'||typeof value==='boolean')return;
  if(typeof value==='number'){if(!Number.isFinite(value))fail('snapshot_archive_invalid');return;}
  if(!value||typeof value!=='object'||ancestors.has(value))fail('snapshot_archive_invalid');
  const prototype=Object.getPrototypeOf(value);
  if(!Array.isArray(value)&&prototype!==Object.prototype&&prototype!==null)fail('snapshot_archive_invalid');
  ancestors.add(value);
  if(Array.isArray(value)){for(const entry of value)checkJson(entry,ancestors,depth+1);}
  else for(const [key,entry]of Object.entries(value)){if(['__proto__','constructor','prototype'].includes(key))fail('snapshot_archive_invalid');checkJson(entry,ancestors,depth+1);}
  ancestors.delete(value);
}
function encodeFrame(frame:Record<string,unknown>,limit:number){
  if(!frame||Array.isArray(frame)||typeof frame!=='object')fail('snapshot_archive_invalid');
  checkJson(frame);
  const bytes=Buffer.from(JSON.stringify(frame)+'\n');if(bytes.length>limit)fail('snapshot_archive_limit');return bytes;
}
function decodeHeader(bytes:Buffer):SourceSnapshotArchiveHeader{
  try{
    const value=JSON.parse(bytes.toString('utf8'));
    if(!value||Object.keys(value).sort().join(',')!=='cipher,createdAt,id,iv,kdf,salt,version'||value.version!==1||value.cipher!=='AES-256-GCM'||value.kdf!=='HKDF-SHA256'||!ID.test(value.id)||typeof value.createdAt!=='string'||new Date(value.createdAt).toISOString()!==value.createdAt)throw 0;
    for(const [key,size]of [['salt',32],['iv',12]] as const){if(typeof value[key]!=='string'||!/^[-_A-Za-z0-9]+$/.test(value[key]))throw 0;const buffer=Buffer.from(value[key],'base64url');if(buffer.length!==size||buffer.toString('base64url')!==value[key])throw 0;}
    return Object.freeze(value);
  }catch{fail('snapshot_archive_invalid');}
}

/** One authenticated stream, domain-separated from platform-secret encryption. No key is serialized. */
export async function createSourceSnapshotArchiveWriter(options:Options&{sink:SourceSnapshotArchiveByteSink;id?:string}){
  const limits=limitsFor(options.limits),id=options.id??randomUUID();if(!ID.test(id))fail('snapshot_archive_invalid');checkSignal(options.signal);
  const header:SourceSnapshotArchiveHeader={version:1,id,createdAt:new Date().toISOString(),cipher:'AES-256-GCM',kdf:'HKDF-SHA256',salt:randomBytes(32).toString('base64url'),iv:randomBytes(12).toString('base64url')};
  Object.freeze(header);
  const headerBytes=Buffer.from(JSON.stringify(header)),length=Buffer.alloc(4);length.writeUInt32BE(headerBytes.length);
  const aad=Buffer.concat([MAGIC,length,headerBytes]),key=material(options.masterKey,Buffer.from(header.salt,'base64url'));
  const cipher=createCipheriv('aes-256-gcm',key,Buffer.from(header.iv,'base64url'));key.fill(0);cipher.setAAD(aad);
  let state:'open'|'finished'|'failed'='open',frames=0,plaintextBytes=0,aborted=false,queue:Promise<unknown>=Promise.resolve();const hash=createHash('sha256');
  async function abort(){state='failed';if(!aborted){aborted=true;try{await options.sink.abort();}catch{/* Never expose a sink exception or its private path. */}}}
  async function guarded<T>(operation:()=>Promise<T>):Promise<T>{try{return await operation();}catch(error){if(state!=='finished')await abort();throw knownError(error);}}
  function serial<T>(operation:()=>Promise<T>){const pending=queue.then(()=>guarded(operation));queue=pending.catch(()=>{});return pending;}
  try{await options.sink.write(aad);checkSignal(options.signal);}catch(error){await abort();throw knownError(error);}
  return {
    header,
    write(frame:Record<string,unknown>){return serial(async()=>{
      if(state!=='open')fail('snapshot_archive_closed');checkSignal(options.signal);const bytes=encodeFrame(frame,limits.frameBytes);
      if(frames+1>limits.frames||plaintextBytes+bytes.length>limits.plaintextBytes)fail('snapshot_archive_limit');
      await options.sink.write(cipher.update(bytes));checkSignal(options.signal);hash.update(bytes);frames++;plaintextBytes+=bytes.length;
    });},
    finish(){return serial(async():Promise<SourceSnapshotArchiveSummary>=>{
      if(state!=='open')fail('snapshot_archive_closed');checkSignal(options.signal);if(!frames)fail('snapshot_archive_invalid');
      const final=cipher.final();if(final.length){await options.sink.write(final);checkSignal(options.signal);}await options.sink.write(cipher.getAuthTag());checkSignal(options.signal);state='finished';
      return {header,frames,plaintextBytes,plaintextSha256:hash.digest('hex')};
    });},
    abort(){return serial(abort);},
  };
}

/** Calls complete only after the final GCM tag succeeds; all earlier sink writes are provisional. */
export async function verifySourceSnapshotArchive(options:Options&{source:AsyncIterable<Uint8Array>;sink:SourceSnapshotArchiveFrameSink}):Promise<SourceSnapshotArchiveSummary>{
  const limits=limitsFor(options.limits);let prefix=Buffer.alloc(0),tail=Buffer.alloc(0),pendingLine=Buffer.alloc(0),header:SourceSnapshotArchiveHeader|undefined;
  let decipher:DecipherGCM|undefined,plaintextBytes=0,frames=0,ciphertextBytes=0;const hash=createHash('sha256');
  async function consume(bytes:Buffer){
    if(!bytes.length)return;plaintextBytes+=bytes.length;if(plaintextBytes>limits.plaintextBytes)fail('snapshot_archive_limit');hash.update(bytes);
    pendingLine=Buffer.concat([pendingLine,bytes]);
    for(;;){const newline=pendingLine.indexOf(10);if(newline<0)break;if(newline+1>limits.frameBytes||newline===0)fail('snapshot_archive_limit');
      const line=pendingLine.subarray(0,newline);pendingLine=pendingLine.subarray(newline+1);let frame:Record<string,unknown>;
      try{const text=new TextDecoder('utf-8',{fatal:true}).decode(line);frame=JSON.parse(text);if(!frame||Array.isArray(frame)||typeof frame!=='object')throw 0;checkJson(frame);}catch{fail('snapshot_archive_invalid');}
      if(++frames>limits.frames)fail('snapshot_archive_limit');await options.sink.write(frame);
    }
    if(pendingLine.length>=limits.frameBytes)fail('snapshot_archive_limit');
  }
  try{
    checkSignal(options.signal);
    for await(const value of options.source){
      checkSignal(options.signal);if(!(value instanceof Uint8Array)||value.length>8*1024*1024)fail('snapshot_archive_limit');let bytes=Buffer.from(value);
      ciphertextBytes+=bytes.length;if(ciphertextBytes>limits.plaintextBytes+MAX_HEADER+MAGIC.length+4+TAG_BYTES)fail('snapshot_archive_limit');
      if(!header){
        prefix=Buffer.concat([prefix,bytes]);if(prefix.length<MAGIC.length+4)continue;
        if(!prefix.subarray(0,MAGIC.length).equals(MAGIC))fail('snapshot_archive_invalid');const size=prefix.readUInt32BE(MAGIC.length);if(!size||size>MAX_HEADER)fail('snapshot_archive_invalid');
        const offset=MAGIC.length+4+size;if(prefix.length<offset)continue;
        header=decodeHeader(prefix.subarray(MAGIC.length+4,offset));const key=material(options.masterKey,Buffer.from(header.salt,'base64url'));
        decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(header.iv,'base64url'));key.fill(0);decipher.setAAD(prefix.subarray(0,offset));bytes=prefix.subarray(offset);prefix=Buffer.alloc(0);
      }
      tail=Buffer.concat([tail,bytes]);if(tail.length>TAG_BYTES){await consume(decipher!.update(tail.subarray(0,-TAG_BYTES)));tail=tail.subarray(-TAG_BYTES);}
    }
    if(!header||!decipher||tail.length!==TAG_BYTES)fail('snapshot_archive_invalid');
    try{decipher.setAuthTag(tail);await consume(decipher.final());}catch{fail('snapshot_archive_invalid');}
    if(pendingLine.length||!frames)fail('snapshot_archive_invalid');checkSignal(options.signal);
    const summary={header,frames,plaintextBytes,plaintextSha256:hash.digest('hex')};await options.sink.complete(summary);return summary;
  }catch(error){try{await options.sink.abort();}catch{}throw error instanceof SourceSnapshotArchiveError?error:new SourceSnapshotArchiveError('snapshot_archive_invalid');}
}
