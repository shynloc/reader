"""Exercise actual marker creation in an isolated temporary volume."""
import json,os,sys,tempfile,unittest
from unittest.mock import patch
sys.path.insert(0,'scripts')
import host_state_provision as p
class StateProvisionTest(unittest.TestCase):
 def test_real_fact_construction_and_reinspection(self):
  with tempfile.TemporaryDirectory() as directory:
   os.chown(directory,100,101);os.chmod(directory,0o700)
   class Gate:pass
   gate=Gate();config={'format':'reader-production-runner/4','stateVolume':'state','runnerId':'1'*64};wp={'generation':'2'*64,'ownerPublicKeySha256':'3'*64,'containers':[{'id':'4'*64}]};pg={'runnerPolicySha256':'5'*64,'generation':'2'*64,'databaseOid':'16384','systemIdentifier':'1234','volumeName':'pg'};media={'runnerPolicySha256':'5'*64,'generation':'2'*64,'volumeName':'media','reviewedRunnerRunning':False}
   item={'HostConfig':{'PortBindings':{'3000/tcp':[{'HostIp':'127.0.0.1','HostPort':'5588'}]}},'Config':{'Labels':{'com.docker.compose.project':'reader'}}}
   def docker(args):return 'daemon' if args[:1]==['info'] else json.dumps(item)
   def opened(_):return os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
   def vol(name):return {'pg':'a'*64,'media':'b'*64,'state':'c'*64}[name]
   stat_original=os.stat
   def mocked_stat(path,**kwargs):return stat_original(directory if isinstance(path,str) and path.startswith('/var/lib/docker/volumes/') else path,**kwargs)
   with patch.object(p.native,'_CANDIDATE',gate),patch.object(p.native,'assert_native_production_gate'),patch.object(p.runner,'_config',return_value=(config,'5'*64,wp,'6'*64)),patch.object(p.clone,'require_completed_reader_clone',return_value=pg),patch.object(p.fresh,'require_fresh_media_volume',return_value=media),patch.object(p.runner,'_container'),patch.object(p,'_mounts'),patch.object(p.docker,'_exec',side_effect=docker),patch.object(p.writer,'_inspect',return_value=(False,'no')),patch.object(p.paths,'_open_root_controlled_path',side_effect=opened),patch.object(p.backup,'_mount'),patch.object(p.identity,'_volume',side_effect=vol),patch.object(p.os.path,'realpath',side_effect=lambda x:x),patch.object(p.os,'stat',side_effect=mocked_stat),patch.object(p.approval,'consume_host_approval'):
    # Fake stat must not alter open fd identity, and does not assert real Docker.
    candidate=p.observe(gate);result=p.provision(gate)
    self.assertEqual(candidate['stateStoreId'],result['stateStoreId'])
 def test_marker_is_exclusive_and_exactly_bound(self):
  with tempfile.TemporaryDirectory() as directory:
   os.chown(directory,100,101);os.chmod(directory,0o700);st=os.stat(directory)
   fields={'daemonId':'fixture-daemon','composeProject':'reader','pgDatabase':'reader','pgDatabaseOid':'16384','pgSystemIdentifier':'1234','pgRole':'reader','pgVolumeName':'pg','pgVolumeIdentitySha256':'a'*64,'pgVolumeDestination':'/var/lib/postgresql/data','mediaVolumeName':'media','mediaVolumeIdentitySha256':'b'*64,'mediaDestination':'/app/var/media','stateVolumeName':'state','stateVolumeIdentitySha256':'c'*64,'stateDestination':'/run/reader-release-state'}
   class Gate:pass
   gate=Gate()
   def facts(g,store_id,expected_marker=None):
    self.assertIs(g,gate)
    if expected_marker is None:self.assertEqual(os.listdir(directory),[])
    else:
     self.assertEqual(os.listdir(directory),[p.MARKER])
     with open(directory+'/'+p.MARKER,'rb') as f:self.assertEqual(f.read(),expected_marker)
    return {'format':'reader-state-provision-review/1','generation':'d'*64,'writerPolicySha256':'e'*64,'ownerPublicKeySha256':'f'*64,'facts':{**fields,'stateStoreId':store_id},'stateDevice':str(st.st_dev),'stateInode':str(st.st_ino)}
   def opened(_):return os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
   with patch.object(p,'_facts',side_effect=facts),patch.object(p.paths,'_open_root_controlled_path',side_effect=opened),patch.object(p.runner,'_config',return_value=({'stateVolume':'state'},None,None,None)),patch.object(p.approval,'consume_host_approval') as consume:
    candidate=p.observe(gate);self.assertEqual(candidate['reviewSha256'],p.digest(p.identity._canonical(candidate['review'])))
    result=p.provision(gate);self.assertEqual(result['stateStoreId'],candidate['stateStoreId']);self.assertEqual(result['stableTargetFingerprint'],candidate['stableTargetFingerprint']);self.assertEqual(consume.call_count,1)
    info=os.stat(directory+'/'+p.MARKER);self.assertEqual((info.st_uid,info.st_gid,info.st_mode&0o777,info.st_nlink),(100,101,0o600,1))
    with open(directory+'/'+p.MARKER,'rb') as f:raw=f.read()
    self.assertEqual(p.digest(raw),result['markerSha256']);self.assertEqual(json.loads(raw)['stableTargetFingerprint'],candidate['stableTargetFingerprint'])
    with self.assertRaises(AssertionError):p.observe(gate)
if __name__=='__main__':unittest.main()
