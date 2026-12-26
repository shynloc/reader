import base64, datetime, hashlib, json, os, subprocess, sys, unittest
from types import SimpleNamespace, ModuleType
if os.name == "nt": sys.modules["fcntl"] = ModuleType("fcntl")
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives import serialization
from unittest.mock import patch
sys.path.insert(0,os.path.abspath('scripts'))
import host_topic_signing as signing
import host_cutover_release as state
import host_media_attestation as attest

def key(): return Ed25519PrivateKey.generate().private_bytes(serialization.Encoding.DER,serialization.PrivateFormat.PKCS8,serialization.NoEncryption())
def crypto(op, private, payload=b''):
    k=serialization.load_der_private_key(bytes(private),password=None)
    return k.public_key().public_bytes(serialization.Encoding.DER,serialization.PublicFormat.SubjectPublicKeyInfo) if op=='public' else k.sign(payload)
def verify(data, signature, public): serialization.load_der_public_key(public).verify(signature,data)
def b64(v): return base64.urlsafe_b64encode(v).decode().rstrip('=')
def utc(dt): return dt.strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3]+'Z'

class TopicSignTest(unittest.TestCase):
    def setUp(self):
        self.owner_private=key();self.host_private=key()
        self.owner=crypto('public',self.owner_private);self.host=crypto('public',self.host_private)
        now=datetime.datetime.now(datetime.timezone.utc)
        self.start=utc(now-datetime.timedelta(seconds=10));self.end=utc(now+datetime.timedelta(minutes=5))
        self.gate=SimpleNamespace(media_claim={'issuedAt':self.start,'expiresAt':self.end},topic_signed=False)
        self.observed={'format':'reader-host-topic-observation/1','sourceOperationId':'11111111-1111-4111-8111-111111111111','receiptSha256':'a'*64,'pending':{'test':'value'},'mediaBindingFingerprint':'b'*64,'intent':{'test':'intent'},'intentSha256':'c'*64}
        self.gate.topic_observation=self.observed
        def read(name,mode,size): return {'owner-key.der':self.owner,'host-public-key.der':self.host,'host-signing-key.der':self.host_private}[name]
        self.read=read
    def run_case(self,kind,forged=False):
        self.gate.topic_signed=False;self.gate.topic_observation_action='observe-'+kind
        if kind=='proposal':
            review={'format':'reader-production-topic-review/1','mediaBindingFingerprint':'b'*64,'topicReviewReceiptSha256':'a'*64,'pendingSha256':state._fingerprint(self.observed['pending']),'issuedAt':self.start,'expiresAt':self.end,'nonce':'d'*64}
            payload=b'reader-workbench:production-topic-review:v1\0'+attest._canonical(review)
        else:
            review={'format':'reader-production-topic-execution-review/1','intentSha256':'c'*64,'issuedAt':self.start,'expiresAt':self.end,'nonce':'d'*64}
            payload=b'reader-workbench:production-topic-execution-review:v1\0'+json.dumps(review,separators=(',',':')).encode()
        signature=b64(crypto('sign',self.owner_private,payload))
        if forged: review['nonce']='e'*64
        request={'format':'reader-host-topic-sign-request/1','action':'sign-'+kind,'sourceOperationId':self.observed['sourceOperationId'],'review':review,'ownerSignature':signature}
        with patch.object(signing,'_request',return_value=request),patch.object(signing,'_observe',return_value=self.observed),patch.object(signing.native,'assert_native_production_gate'),patch.object(signing.approval,'_read_file',side_effect=self.read),patch.object(signing.writer,'_policy',return_value=({'ownerPublicKeySha256':hashlib.sha256(self.owner).hexdigest()},None)),patch.object(signing.attest,'_crypto',side_effect=crypto),patch.object(signing.approval,'_signature',side_effect=verify):
            if forged:
                with self.assertRaises(Exception): signing.sign(self.gate)
                self.assertFalse(self.gate.topic_signed)
            else:
                result=signing.sign(self.gate);self.assertEqual(result['format'],'reader-host-topic-signature/1')
                signing.approval._signature(payload,attest._signature(result['hostSignature']),self.host)
                with self.assertRaises(Exception): signing.sign(self.gate)
    def test_authenticated_projection_detects_change(self):
        op=self.observed['sourceOperationId'];digest='a'*64
        seq={'lastValue':'1','isCalled':False}
        transition={'format':'reader-topic-transition/1',**{k:digest for k in ('beforePublicSha256','afterPublicSha256','beforePublicRowsSha256','afterPublicRowsSha256','otherPublicTablesSha256','otherSequencesSha256')},'sequenceBefore':seq,'sequenceAfter':seq,'sequenceChangeNonTransactional':False}
        plan={'format':'reader-private-restore-plan/1','canApply':False,'blockingCodes':['topic_change_not_implemented'],'reader':{'canApply':True},'protectedPublicSha256':digest,'topicTransition':transition}
        plan['planSha256']=hashlib.sha256(json.dumps(plan,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()
        raw=json.dumps(plan,separators=(',',':'),ensure_ascii=False).encode()
        profile={'stateStoreId':'22222222-2222-4222-8222-222222222222','sourceCapabilityFingerprint':'b'*64,'stableTargetFingerprint':'c'*64}
        receipt={'format':'reader-production-topic-review-receipt/1','operationId':op,'stateStoreId':profile['stateStoreId'],'sourceFingerprint':profile['sourceCapabilityFingerprint'],'stableTargetFingerprint':profile['stableTargetFingerprint'],'canApply':False,'bindingSignsProjection':False,'authorization':'not-granted','leaseSha256':'d'*64,'chunkSha256':['e'*64],'planBytesSha256':hashlib.sha256(raw).hexdigest(),'restorePlanSha256':plan['planSha256'],'topicTransitionSha256':state._fingerprint(transition)}
        terminal={'format':'reader-production-release-terminal/2','operationId':op,'leaseSha256':'d'*64,'status':'completed','checkpointSha256':None,'resolvesOperationId':None}
        def record(directory,name,key):
            if name.startswith('topic-review-'): return receipt,'f'*64
            if name.startswith('lease-'): return {'operationId':op,'operationScope':'read-only-plan'},'d'*64
            return terminal,'0'*64
        with patch.object(signing.os,'listdir',return_value=['lease-0000000000.json']),patch.object(signing.state,'_record',side_effect=record),patch.object(signing.state,'_topic_chunks',return_value=raw):
            _,pending,sha=signing._projection(None,None,profile,op)
            self.assertEqual(sha,'f'*64);self.assertEqual(pending['approvedRestorePlanSha256'],plan['planSha256'])
        with patch.object(signing.os,'listdir',return_value=['lease-0000000000.json']),patch.object(signing.state,'_record',side_effect=record),patch.object(signing.state,'_topic_chunks',return_value=raw+b' '):
            with self.assertRaises(Exception): signing._projection(None,None,profile,op)

    def test_proposal_and_tamper(self): self.run_case('proposal');self.run_case('proposal',True)
    def test_execution_and_tamper(self): self.run_case('execution');self.run_case('execution',True)

if __name__=='__main__':unittest.main()
