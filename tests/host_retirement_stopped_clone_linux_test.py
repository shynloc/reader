"""Stopped clone retirement refuses changed identity without starting Docker."""
import os,sys,tempfile,unittest,json
from unittest.mock import patch
sys.path.insert(0,'scripts')
import host_retirement_window as w
class StoppedCloneTest(unittest.TestCase):
 def test_stopped_identity_and_volume_are_required(self):
  with tempfile.TemporaryDirectory() as path:
   st=os.stat(path);g='a'*64;policysha='b'*64;ident='c'*64;nonce='d'*64
   cp={'generation':g,'volumeName':'readerwb-pg-fixture','containerName':'readerwb-pg-other','imageId':'sha256:'+'e'*64,'networkName':'readerwb-pgnet-test','sourceDumpSha256':'f'*64,'sourceDumpBytes':100}
   create={'format':'reader-fresh-pg-create-intent/1','policySha256':policysha,'generation':g,'volumeName':cp['volumeName'],'containerName':cp['containerName'],'nonce':nonce,'reviewNonce':'1'*64,'reviewSha256':'2'*64}
   created={'format':'reader-fresh-pg-created/1','intentSha256':w.sha(w.clone._canonical(create)),'containerId':ident,'volumeDevice':str(st.st_dev),'volumeInode':str(st.st_ino),'identity':{'databaseOid':'1','systemIdentifier':'2','postmasterStartEpochMicros':'3'},'initiallyEmpty':True}
   pending={'format':'reader-fresh-pg-restore-intent/1','policySha256':policysha,'generation':g,'createSha256':w.sha(w.clone._canonical(created)),'sourceDumpSha256':cp['sourceDumpSha256'],'sourceDumpBytes':100,'reviewNonce':'3'*64,'reviewSha256':'4'*64}
   restored={'format':'reader-fresh-pg-restored/1','intentSha256':w.sha(w.clone._canonical(pending)),'restoreExitCode':0,'containerId':ident,'identity':created['identity']}
   records={'create-intent.json':create,'created.json':created,'restore-intent.json':pending,'restored.json':restored}
   class Journal:
    def read(self,name):return records[name]
   container={'Id':ident,'Name':'/'+cp['containerName'],'Image':cp['imageId'],'State':{'Running':False,'Pid':0},'Config':{'Labels':{'reader.fresh-pg':nonce}},'HostConfig':{'Privileged':False,'RestartPolicy':{'Name':'no'},'PortBindings':None},'Mounts':[{'Destination':'/var/lib/postgresql/data','Type':'volume','Name':cp['volumeName'],'Source':path,'RW':True}]}
   calls=[]
   def docker(args):calls.append(args);return json.dumps(container)
   with patch.object(w.docker,'_exec',side_effect=docker),patch.object(w.clone,'_approval'),patch.object(w.clone,'_volume',return_value=path),patch.object(w.clone,'_volume_mounts'),patch.object(w.clone,'_network'):
    w._stopped_clone(cp,policysha,Journal(),{'runnerId':'9'*64})
    self.assertTrue(all(x[:2]==['container','inspect'] for x in calls))
    container['State']['Running']=True
    with self.assertRaises(RuntimeError):w._stopped_clone(cp,policysha,Journal(),{'runnerId':'9'*64})
    container['State']['Running']=False;created['volumeInode']='1';pending['createSha256']=w.sha(w.clone._canonical(created));restored['intentSha256']=w.sha(w.clone._canonical(pending))
    with self.assertRaises(RuntimeError):w._stopped_clone(cp,policysha,Journal(),{'runnerId':'9'*64})
if __name__=='__main__':unittest.main()
