import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {lstat,mkdir,mkdtemp,realpath,rmdir,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {parseOwnerImageContextOptions,prepareOwnerImageContext,validateOwnerPublicKey} from '../scripts/create-owner-image-context.mjs';

test('CLI accepts SHA-256 options and rejects duplicates',()=>{
 assert.deepEqual(parseOwnerImageContextOptions(['--owner-sha256='+'a'.repeat(64)]),{'owner-sha256':'a'.repeat(64)});
 assert.throws(()=>parseOwnerImageContextOptions(['--owner-sha256=a','--owner-sha256=b']));
});

test('only exact canonical Ed25519 SPKI matching the independently supplied pin is accepted',()=>{
 // Public RFC test vector used in memory only, never written into a build context.
 const key=Buffer.from('302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a','hex');
 const pin=createHash('sha256').update(key).digest('hex');
 assert.deepEqual(validateOwnerPublicKey(key,pin),{ownerSha256:pin,ownerBytes:44});
 assert.throws(()=>validateOwnerPublicKey(key,'0'.repeat(64)));
 assert.throws(()=>validateOwnerPublicKey(Buffer.concat([key,Buffer.alloc(4)]),pin));
 const bad=Buffer.from(key);bad[0]^=1;assert.throws(()=>validateOwnerPublicKey(bad,createHash('sha256').update(bad).digest('hex')));
});

test('incorrect snapshot digest refuses before reading key or creating an output context',async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'reader-owner-context-test-'))),sourceDir=join(root,'source');
 const sourceManifestPath=join(root,'manifest.json'),outputDir=join(root,'output-'+randomBytes(8).toString('hex'));
 try{
  await mkdir(sourceDir);await writeFile(sourceManifestPath,'invalid', {flag:'wx'});
  await assert.rejects(prepareOwnerImageContext({sourceDir,sourceManifestPath,sourceManifestSha256:'0'.repeat(64),
    ownerSpkiPath:join(root,'absent-public-key.der'),ownerSha256:'1'.repeat(64),outputDir}));
  await assert.rejects(lstat(outputDir),{code:'ENOENT'});
 }finally{await unlink(sourceManifestPath);await rmdir(sourceDir);await rmdir(root);}
});
