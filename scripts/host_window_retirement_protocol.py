"""Pure replay-prefix checks for a future retirement integration.

No path, signature, journal, archive or operation capability is read here.
Callers must separately authenticate an Owner review and completed archive
before using the result; this helper does not authorize a new window.
"""
import hashlib,json,re
_HASH=re.compile(r'^[a-f0-9]{64}$')
_SCOPES={'writers','postgres','runner','production-runner','host-attestation','fence-holder','network-fence','media-fence','media-provision','clone-gate','pg-provision','pg-import','reader-freeze','cutover-release','source-release','restart-window','restart-restore','retire-window','state-provision'}
def _fail():raise ValueError('retirement replay evidence invalid')
def _encode(v):return (json.dumps(v,sort_keys=True,separators=(',',':'),ensure_ascii=True)+'\n').encode('ascii')
def validate_retired_replay_prefix(records,review,new_generation):
 keys={'format','oldGeneration','ownerPublicKeySha256','replayCount','replayTipSha256','archiveManifestSha256','nftSnapshotSha256'}
 if type(review) is not dict or set(review)!=keys or review['format']!='reader-window-retirement-review/1' or not all(type(review[k]) is str and _HASH.fullmatch(review[k]) for k in ('oldGeneration','ownerPublicKeySha256','replayTipSha256','archiveManifestSha256','nftSnapshotSha256')) or type(new_generation) is not str or not _HASH.fullmatch(new_generation) or new_generation==review['oldGeneration'] or type(records) is not list or type(review['replayCount']) is not int or not 0<=review['replayCount']<=len(records):_fail()
 previous='0'*64;seen=set();floor=0
 names={'format','sequence','scope','nonce','ownerPublicKeySha256','reviewSha256','observedAtMs','previousSha256'}
 for i,row in enumerate(records,1):
  if type(row) is not dict or set(row)!=names or row['format']!='reader-host-review-consumed/1' or row['sequence']!=i or row['scope'] not in _SCOPES or row['previousSha256']!=previous or row['ownerPublicKeySha256']!=review['ownerPublicKeySha256'] or type(row['nonce']) is not str or not _HASH.fullmatch(row['nonce']) or row['nonce'] in seen or type(row['reviewSha256']) is not str or not _HASH.fullmatch(row['reviewSha256']) or type(row['observedAtMs']) is not int or row['observedAtMs']<floor:_fail()
  seen.add(row['nonce']);floor=row['observedAtMs'];previous=hashlib.sha256(_encode(row)).hexdigest()
  if i==review['replayCount'] and previous!=review['replayTipSha256']:_fail()
  if i>review['replayCount'] and row['scope'] in ('writers','fence-holder'):_fail()
 if review['replayCount']==0 and review['replayTipSha256']!='0'*64:_fail()
 return {'format':'reader-window-retirement-replay-inspection/1','prefixMatches':True,'newWindowAuthorized':False}

# Signed archive proof is a separately checked capability.  It is still not a
# filesystem check: the integration must independently verify archived files.
def validate_signed_retirement(records,policy,policy_bytes,initial_approval,completion,completion_bytes,completion_approval,owner_public,new_generation):
 import base64
 import host_quarantine_approval as approval
 import host_media_attestation as attest
 if type(policy) is not dict or set(policy)!={'format','review','writerPolicySha256'} or policy['format']!='reader-window-retirement-policy/1' or type(policy['writerPolicySha256']) is not str or not _HASH.fullmatch(policy['writerPolicySha256']) or type(policy_bytes) is not bytes or policy_bytes!=_encode(policy) or type(completion_bytes) is not bytes or completion_bytes!=_encode(completion) or type(owner_public) is not bytes or len(owner_public)!=44:_fail()
 review=policy['review'];validate_retired_replay_prefix(records,review,new_generation)
 if hashlib.sha256(owner_public).hexdigest()!=review['ownerPublicKeySha256']:_fail()
 expected_completion={'format':'reader-window-retirement-complete/1','oldGeneration':review['oldGeneration'],'policySha256':hashlib.sha256(policy_bytes).hexdigest(),'archiveManifestSha256':review['archiveManifestSha256'],'nftSnapshotSha256':review['nftSnapshotSha256'],'replayCount':review['replayCount'],'replayTipSha256':review['replayTipSha256'],'archiveVerified':True,'nftRetired':True}
 if completion!=expected_completion:_fail()
 def signed(value,bound):
  fields={'format','scope','generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256','nonce','issuedAtMs','expiresAtMs','signature'}
  if type(value) is not dict or set(value)!=fields or value['format']!='reader-host-quarantine-review/1' or value['scope']!='retire-window' or value['generation']!=review['oldGeneration'] or value['writerPolicySha256']!=policy['writerPolicySha256'] or value['pgPolicySha256']!=bound or value['ownerPublicKeySha256']!=review['ownerPublicKeySha256'] or type(value['nonce']) is not str or not _HASH.fullmatch(value['nonce']) or type(value['issuedAtMs']) is not int or type(value['expiresAtMs']) is not int or not 0<value['expiresAtMs']-value['issuedAtMs']<=900000:_fail()
  sig=attest._signature(value['signature']);body=approval._DOMAIN+approval._canonical({k:v for k,v in value.items() if k!='signature'});approval._signature(body,sig,owner_public);digest=hashlib.sha256(body+sig).hexdigest()
  found=[x for x in records[review['replayCount']:] if x['scope']=='retire-window' and x['nonce']==value['nonce'] and x['reviewSha256']==digest and value['issuedAtMs']<=x['observedAtMs']<value['expiresAtMs']]
  if len(found)!=1:_fail()
  return found[0]['sequence']
 first=signed(initial_approval,hashlib.sha256(policy_bytes).hexdigest());second=signed(completion_approval,hashlib.sha256(completion_bytes).hexdigest())
 if first>=second:_fail()
 return {'format':'reader-window-retirement-signature-inspection/1','signaturesVerified':True,'replayPrefixVerified':True,'filesystemVerified':False,'newWindowAuthorized':False}
