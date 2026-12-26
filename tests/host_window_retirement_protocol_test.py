import sys,unittest,hashlib,base64,json,types
from unittest.mock import patch
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding,PublicFormat
sys.path.insert(0,'scripts')
import host_window_retirement_protocol as p
class ReplayPrefixTest(unittest.TestCase):
 def test_third_generation_uses_newest_retired_prefix(self):
  rows=[]
  def append(scope):
   previous=hashlib.sha256(p._encode(rows[-1])).hexdigest() if rows else '0'*64
   n=len(rows)+1;rows.append({'format':'reader-host-review-consumed/1','sequence':n,'scope':scope,'nonce':f'{n:064x}','ownerPublicKeySha256':'b'*64,'reviewSha256':'c'*64,'observedAtMs':n,'previousSha256':previous})
  append('writers');firsttip=hashlib.sha256(p._encode(rows[-1])).hexdigest()
  first={'format':'reader-window-retirement-review/1','oldGeneration':'d'*64,'ownerPublicKeySha256':'b'*64,'replayCount':1,'replayTipSha256':firsttip,'archiveManifestSha256':'e'*64,'nftSnapshotSha256':'f'*64}
  append('retire-window');append('retire-window');append('writers');append('fence-holder')
  with self.assertRaises(ValueError):p.validate_retired_replay_prefix(rows,first,'1'*64)
  second={**first,'oldGeneration':'2'*64,'replayCount':len(rows),'replayTipSha256':hashlib.sha256(p._encode(rows[-1])).hexdigest()}
  append('retire-window');append('retire-window')
  self.assertTrue(p.validate_retired_replay_prefix(rows,second,'3'*64)['prefixMatches'])
  append('writers')
  with self.assertRaises(ValueError):p.validate_retired_replay_prefix(rows,second,'3'*64)
 def test_requires_matching_prefix_and_rejects_new_writers(self):
  row={'format':'reader-host-review-consumed/1','sequence':1,'scope':'writers','nonce':'a'*64,'ownerPublicKeySha256':'b'*64,'reviewSha256':'c'*64,'observedAtMs':1,'previousSha256':'0'*64}
  tip=hashlib.sha256(p._encode(row)).hexdigest();review={'format':'reader-window-retirement-review/1','oldGeneration':'d'*64,'ownerPublicKeySha256':'b'*64,'replayCount':1,'replayTipSha256':tip,'archiveManifestSha256':'e'*64,'nftSnapshotSha256':'f'*64}
  self.assertTrue(p.validate_retired_replay_prefix([row],review,'1'*64)['prefixMatches'])
  second={**row,'sequence':2,'nonce':'2'*64,'scope':'fence-holder','previousSha256':tip,'observedAtMs':2}
  with self.assertRaises(ValueError):p.validate_retired_replay_prefix([row,second],review,'1'*64)
  second['scope']='pg-import';self.assertTrue(p.validate_retired_replay_prefix([row,second],review,'1'*64)['prefixMatches'])
  with self.assertRaises(ValueError):p.validate_retired_replay_prefix([row],review,'d'*64)
 def test_two_independent_signatures_and_replay_are_bound(self):
  key=Ed25519PrivateKey.generate();pub=key.public_key().public_bytes(Encoding.DER,PublicFormat.SubjectPublicKeyInfo);owner=hashlib.sha256(pub).hexdigest()
  review={'format':'reader-window-retirement-review/1','oldGeneration':'a'*64,'ownerPublicKeySha256':owner,'replayCount':0,'replayTipSha256':'0'*64,'archiveManifestSha256':'b'*64,'nftSnapshotSha256':'c'*64}
  policy={'format':'reader-window-retirement-policy/1','review':review,'writerPolicySha256':'d'*64};pr=p._encode(policy)
  completion={'format':'reader-window-retirement-complete/1','oldGeneration':'a'*64,'policySha256':hashlib.sha256(pr).hexdigest(),'archiveManifestSha256':'b'*64,'nftSnapshotSha256':'c'*64,'replayCount':0,'replayTipSha256':'0'*64,'archiveVerified':True,'nftRetired':True};cr=p._encode(completion)
  domain=b'reader-workbench:host-quarantine-review:v1\0'
  canonical=lambda x:json.dumps(x,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')
  def sign(bound,nonce):
   x={'format':'reader-host-quarantine-review/1','scope':'retire-window','generation':'a'*64,'writerPolicySha256':'d'*64,'pgPolicySha256':bound,'ownerPublicKeySha256':owner,'nonce':nonce,'issuedAtMs':1,'expiresAtMs':1000}
   sig=key.sign(domain+canonical(x));x['signature']=base64.urlsafe_b64encode(sig).decode().rstrip('=');return x
  a=sign(hashlib.sha256(pr).hexdigest(),'1'*64);b=sign(hashlib.sha256(cr).hexdigest(),'2'*64)
  def row(x,i,prev):
   body=domain+canonical({k:v for k,v in x.items() if k!='signature'});sig=base64.urlsafe_b64decode(x['signature']+'==')
   return {'format':'reader-host-review-consumed/1','sequence':i,'scope':'retire-window','nonce':x['nonce'],'ownerPublicKeySha256':owner,'reviewSha256':hashlib.sha256(body+sig).hexdigest(),'observedAtMs':2,'previousSha256':prev}
  one=row(a,1,'0'*64);two=row(b,2,hashlib.sha256(p._encode(one)).hexdigest())
  approval=types.SimpleNamespace(_DOMAIN=domain,_canonical=canonical,_signature=lambda body,sig,public:key.public_key().verify(sig,body))
  attest=types.SimpleNamespace(_signature=lambda v:base64.urlsafe_b64decode(v+'=='))
  with patch.dict(sys.modules,{'host_quarantine_approval':approval,'host_media_attestation':attest}):
   self.assertTrue(p.validate_signed_retirement([one,two],policy,pr,a,completion,cr,b,pub,'e'*64)['signaturesVerified'])
   with self.assertRaises(ValueError):p.validate_signed_retirement([one,two],policy,pr,a,completion,cr,a,pub,'e'*64)
if __name__=='__main__':unittest.main()
