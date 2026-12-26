import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {signOwnerUnknownReaderBaseline,verifyOwnerReviewedReaderBaseline} from '../src/lib/workbench/production-reader-baseline';
test('unknown baseline owner decision binds actual source and target and detects tampering',()=>{
 const pair=generateKeyPairSync('ed25519'),der=pair.publicKey.export({format:'der',type:'spki'}),owner={ownerPublicKeySpkiBase64:der.toString('base64'),ownerPublicKeySha256:createHash('sha256').update(der).digest('hex')};
 const expected={sourceFingerprint:'a'.repeat(64),stableTargetFingerprint:'b'.repeat(64),targetDataSha256:'c'.repeat(64)};
 const signed=signOwnerUnknownReaderBaseline({format:'reader-production-unknown-baseline-review/1',...expected,resolutions:{}},pair.privateKey);
 assert.equal(verifyOwnerReviewedReaderBaseline(signed,owner,expected).verification.mode,'unknown');
 assert.throws(()=>verifyOwnerReviewedReaderBaseline(signed,owner,{...expected,targetDataSha256:'d'.repeat(64)}));
 assert.throws(()=>verifyOwnerReviewedReaderBaseline({...signed,resolutions:{['reader-issue-'+ '1'.repeat(32)]:{kind:'keep-target',reason:'x'}}},owner,expected));
});
