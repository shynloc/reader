import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createSourceSnapshotArchiveWriter,verifySourceSnapshotArchive,SourceSnapshotArchiveError} from '../src/lib/workbench/source-snapshot-archive';

const master='fixture-only-'+randomBytes(32).toString('hex');
function byteSink(){const parts:Buffer[]=[];let aborted=0;return {sink:{async write(bytes:Uint8Array){parts.push(Buffer.from(bytes));},async abort(){aborted++;parts.length=0;}},bytes:()=>Buffer.concat(parts),aborts:()=>aborted};}
function frameSink(){const staged:Record<string,unknown>[]=[];let published:Record<string,unknown>[]|null=null,completed=0,aborted=0;return {sink:{async write(value:Record<string,unknown>){staged.push(value);},async complete(){published=[...staged];completed++;},async abort(){staged.length=0;published=null;aborted++;}},published:()=>published,completes:()=>completed,aborts:()=>aborted};}
async function* chunks(bytes:Buffer,size=13){for(let offset=0;offset<bytes.length;offset+=size)yield bytes.subarray(offset,offset+size);}
async function archive(frames:Record<string,unknown>[],key=master){const sink=byteSink(),writer=await createSourceSnapshotArchiveWriter({masterKey:key,sink:sink.sink});for(const frame of frames)await writer.write(frame);return {bytes:sink.bytes,summary:await writer.finish(),writer,sink};}
function code(expected:string){return (error:unknown)=>error instanceof SourceSnapshotArchiveError&&error.code===expected&&!error.message.includes(master);}

test('encrypted snapshot round trips exact text cells, without plaintext keys or identity data in archive',async()=>{
  const frames=[{kind:'schema',tables:['wb_users','wb_records']},{kind:'table-rows',table:'wb_records',cells:[['9007199254740993123','{"n":9007199254740993123}','2026-10-29 02:00:00.123456+00',null,'多行\n秘密正文']]},{kind:'media-bytes',base64:Buffer.from([0,1,255,10]).toString('base64')},{kind:'archive-manifest',complete:true}];
  const result=await archive(frames),receiver=frameSink();
  assert.equal(result.bytes().includes(Buffer.from(master)),false);assert.equal(result.bytes().includes(Buffer.from('秘密正文')),false);
  const verified=await verifySourceSnapshotArchive({masterKey:master,source:chunks(result.bytes()),sink:receiver.sink});
  assert.deepEqual(receiver.published(),frames);assert.equal(receiver.completes(),1);assert.equal(receiver.aborts(),0);
  assert.equal(verified.plaintextSha256,result.summary.plaintextSha256);assert.equal(verified.frames,frames.length);assert.equal(verified.header.id,result.summary.header.id);
  assert.equal(Object.isFrozen(result.writer.header),true);assert.equal(Object.isFrozen(verified.header),true);
});
test('fresh salt and IV prevent repeated plaintext from producing the same envelope',async()=>{
  const first=await archive([{kind:'same',text:'same payload'}]),second=await archive([{kind:'same',text:'same payload'}]);
  assert.notEqual(first.summary.header.salt,second.summary.header.salt);assert.notEqual(first.summary.header.iv,second.summary.header.iv);assert.notDeepEqual(first.bytes(),second.bytes());
});
test('wrong key, modified header/ciphertext/tag, truncation or appended bytes never publish provisional frames',async()=>{
  const source=(await archive([{kind:'row',value:'sensitive fixture-only row'}])).bytes(),offset=12+source.readUInt32BE(8);
  const variants=[{bytes:source,key:master+'wrong'},...[[offset,1],[source.length-1,1],[20,1]].map(([index,mask])=>{const bytes=Buffer.from(source);bytes[index]^=mask;return {bytes,key:master};}),{bytes:source.subarray(0,-1),key:master},{bytes:Buffer.concat([source,Buffer.from([1])]),key:master}];
  for(const variant of variants){const receiver=frameSink();await assert.rejects(verifySourceSnapshotArchive({masterKey:variant.key,source:chunks(variant.bytes),sink:receiver.sink}),code('snapshot_archive_invalid'));assert.equal(receiver.published(),null);assert.equal(receiver.completes(),0);assert.equal(receiver.aborts(),1);}
});
test('final authentication happens before complete even when ciphertext yielded valid provisional frames',async()=>{
  const result=await archive([{kind:'row',value:'fixture row'}]),bytes=result.bytes();bytes[bytes.length-1]^=1;
  let provisional=0,complete=0,aborted=0;
  await assert.rejects(verifySourceSnapshotArchive({masterKey:master,source:chunks(bytes,bytes.length),sink:{async write(){provisional++;},async complete(){complete++;},async abort(){aborted++;}}}),code('snapshot_archive_invalid'));
  assert.equal(provisional,1);assert.equal(complete,0);assert.equal(aborted,1);
});
test('writer validates JSON, frame/total limits, missing key and cancellation without private exception text',async()=>{
  for(const frame of [{kind:'bad',number:NaN},{kind:'bad',number:Infinity},{kind:'bad',value:undefined},{kind:'bad',value:1n},{kind:'bad',value:new Date()}]){
    const sink=byteSink(),writer=await createSourceSnapshotArchiveWriter({masterKey:master,sink:sink.sink});await assert.rejects(writer.write(frame),code('snapshot_archive_invalid'));assert.equal(sink.aborts(),1);
  }
  const sink=byteSink();await assert.rejects(createSourceSnapshotArchiveWriter({masterKey:'short',sink:sink.sink}),code('snapshot_archive_key_required'));assert.equal(sink.bytes().length,0);
  const limited=byteSink(),writer=await createSourceSnapshotArchiveWriter({masterKey:master,sink:limited.sink,limits:{frameBytes:30,plaintextBytes:40,frames:1}});
  await writer.write({kind:'one'});await assert.rejects(writer.write({kind:'two'}),code('snapshot_archive_limit'));assert.equal(limited.aborts(),1);
  const controller=new AbortController(),cancelled=byteSink(),cancelWriter=await createSourceSnapshotArchiveWriter({masterKey:master,sink:cancelled.sink,signal:controller.signal});controller.abort();await assert.rejects(cancelWriter.write({kind:'row'}),code('snapshot_archive_cancelled'));assert.equal(cancelled.aborts(),1);
});
test('sink failures abort once and never reveal paths, credentials or raw errors',async()=>{
  let writes=0,aborts=0;const writer=await createSourceSnapshotArchiveWriter({masterKey:master,sink:{async write(){if(++writes===2)throw new Error('C:/private/'+master);},async abort(){aborts++;throw new Error(master);}}});
  await assert.rejects(writer.write({kind:'row'}),code('snapshot_archive_io'));await assert.rejects(writer.finish(),code('snapshot_archive_closed'));assert.equal(aborts,1);
  const result=await archive([{kind:'row'}]),receiver=frameSink();await assert.rejects(verifySourceSnapshotArchive({masterKey:master,source:chunks(result.bytes()),sink:{...receiver.sink,async write(){throw new Error(master);}}}),code('snapshot_archive_invalid'));assert.equal(receiver.completes(),0);assert.equal(receiver.aborts(),1);
});
test('cancellation during an asynchronous header, row or final authentication tag write never reports success',async()=>{
  for(const cancellationWrite of [1,2,3]){
    const controller=new AbortController();let writes=0,aborts=0;
    const create=createSourceSnapshotArchiveWriter({masterKey:master,signal:controller.signal,sink:{async write(){await Promise.resolve();if(++writes===cancellationWrite)controller.abort();},async abort(){aborts++;}}});
    if(cancellationWrite===1)await assert.rejects(create,code('snapshot_archive_cancelled'));
    else{const writer=await create;if(cancellationWrite===2)await assert.rejects(writer.write({kind:'row'}),code('snapshot_archive_cancelled'));else{await writer.write({kind:'row'});await assert.rejects(writer.finish(),code('snapshot_archive_cancelled'));}}
    assert.equal(aborts,1);
  }
});
test('concurrent writes serialize with backpressure and writes after finish do not erase a finished archive',async()=>{
  const sink=byteSink(),writer=await createSourceSnapshotArchiveWriter({masterKey:master,sink:sink.sink});
  await Promise.all([writer.write({kind:'first'}),writer.write({kind:'second'}),writer.write({kind:'third'})]);await writer.finish();const bytes=sink.bytes();
  await assert.rejects(writer.write({kind:'late'}),code('snapshot_archive_closed'));await assert.rejects(writer.finish(),code('snapshot_archive_closed'));assert.equal(sink.aborts(),0);assert.deepEqual(sink.bytes(),bytes);
  const receiver=frameSink();await verifySourceSnapshotArchive({masterKey:master,source:chunks(bytes,1),sink:receiver.sink});assert.deepEqual(receiver.published()?.map(frame=>frame.kind),['first','second','third']);
});
test('reader bounds hostile header lengths, aggregate bytes, oversized frames and cancellation',async()=>{
  const hugeHeader=Buffer.concat([Buffer.from('RWBSP01\n'),Buffer.from([255,255,255,255])]),receiver=frameSink();await assert.rejects(verifySourceSnapshotArchive({masterKey:master,source:chunks(hugeHeader),sink:receiver.sink}),code('snapshot_archive_invalid'));
  const result=await archive([{kind:'row',text:'x'.repeat(200)}]);
  for(const limits of [{frameBytes:50},{plaintextBytes:20},{frames:0}]){const sink=frameSink();await assert.rejects(verifySourceSnapshotArchive({masterKey:master,source:chunks(result.bytes(),16),sink:sink.sink,limits}),code('snapshot_archive_limit'));assert.equal(sink.completes(),0);}
  const controller=new AbortController(),sink=frameSink();controller.abort();await assert.rejects(verifySourceSnapshotArchive({masterKey:master,source:chunks(result.bytes()),sink:sink.sink,signal:controller.signal}),code('snapshot_archive_cancelled'));assert.equal(sink.aborts(),1);
});
