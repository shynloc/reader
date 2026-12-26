"""Exercises state transitions in an isolated filesystem with host I/O mocked."""
import json,os,sys,tempfile,unittest
from unittest.mock import patch
sys.path.insert(0,'scripts')
import host_retirement_window as w
import host_window_retirement_protocol as protocol
class FlowTest(unittest.TestCase):
 def test_prepare_resume_finalize_and_block_marker(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=tmp+'/root';etc=tmp+'/etc';os.mkdir(root,0o700);os.mkdir(etc,0o700)
   os.mkdir(root+'/retirement-control',0o700);os.mkdir(root+'/old-journal',0o700)
   for path,data in ((root+'/old-journal/.lock',b''),(root+'/old-journal/reader.dump',b'fixture'),(etc+'/quarantine.json',b'{}\n'),(etc+'/retire-window-approval.json',b'{}\n')):
    with open(path,'wb') as f:f.write(data)
    os.chmod(path,0o600)
   rootfd=os.open(root,os.O_RDONLY|os.O_DIRECTORY);etcfd=os.open(etc,os.O_RDONLY|os.O_DIRECTORY)
   try:dirs=[w.archive.directory(rootfd,'old-journal')];files=[w.archive.file(etcfd,'quarantine.json')]
   finally:os.close(rootfd);os.close(etcfd)
   generation='a'*64;live={'generation':generation,'ownerPublicKeySha256':'b'*64,'writerPolicySha256':'c'*64,'replayCount':0,'replayTipSha256':'0'*64,'cloneContainerId':'d'*64,'nginxOriginalSha256':'e'*64}
   nft=b'fixture firewall';m={'format':'reader-retirement-manifest/1','directories':dirs,'policyFiles':files,'live':live};mr=w.manifest.encode(m)
   review={'format':'reader-window-retirement-review/1','oldGeneration':generation,'ownerPublicKeySha256':'b'*64,'replayCount':0,'replayTipSha256':'0'*64,'archiveManifestSha256':w.sha(mr),'nftSnapshotSha256':w.sha(nft)}
   p={'format':'reader-window-retirement-policy/1','review':review,'writerPolicySha256':'c'*64};pr=w.manifest.encode(p);a={};ar=b'{}\n'
   for name,data in (('retire-window.json',pr),('retire-window-manifest.json',mr)):
    with open(etc+'/'+name,'wb') as f:f.write(data)
    os.chmod(etc+'/'+name,0o600)
   def mapped(path):return root+path[len('/var/lib/reader-workbench'):] if path.startswith('/var/lib/reader-workbench') else etc+path[len('/etc/reader-workbench'):] if path.startswith('/etc/reader-workbench') else path
   def open_dir(path):return os.open(mapped(path),os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
   def read(path,limit=1048576):
    with open(mapped(path),'rb') as f:return f.read()
   def read_etc(name,mode,limit):return read('/etc/reader-workbench/'+name,limit)
   lexists=os.path.lexists
   class Guard:
    def __init__(self,**kwargs):pass
    def __enter__(self):self.d=open_dir('/var/lib/reader-workbench/retirement-control');return self
    def __exit__(self,*args):os.close(self.d)
   class Replay:
    def read_all(self,key):return [],set(),'0'*64,0
    def close(self):pass
   state={'table':True,'running':True,'crash':True}
   def docker(args):
    if args[:2]==['container','stop']:state['running']=False;return ''
    if args[:2]==['container','inspect']:return json.dumps(state['running'])
    raise AssertionError(args)
   def nft_cmd(args):
    if args[0]=='delete':
     state['table']=False
     if state['crash']:state['crash']=False;raise RuntimeError('fixture interrupted immediately after nft deletion')
     return b''
    return nft
   with patch.object(w,'_load_inputs',return_value=(p,m,a,pr,mr,ar)),patch.object(w.control,'Guard',Guard),patch.object(w.paths,'_open_root_controlled_path',side_effect=open_dir),patch.object(w,'read_root_file',side_effect=read),patch.object(w.os.path,'lexists',side_effect=lambda path:lexists(mapped(path))),patch.object(w.approval,'_read_file',side_effect=read_etc),patch.object(w,'_live',return_value=(live,nft)),patch.object(w.manifest,'collect',return_value={k:v for k,v in m.items() if k!='live'}),patch.object(w,'_old_site'),patch.object(w,'_consume_once'),patch.object(w,'_verify_review'),patch.object(w.peer,'_host_namespace'),patch.object(w.backup,'_security_visibility'),patch.object(w,'_tables',side_effect=lambda:state['table']),patch.object(w.network,'_nft',side_effect=nft_cmd),patch.object(w.docker,'_exec',side_effect=docker),patch.object(w.approval,'_ReplayStore',Replay),patch.object(protocol,'validate_signed_retirement'):
    with self.assertRaises(RuntimeError):w.prepare()
    self.assertTrue(os.path.exists(root+'/retirement-control/in-progress.json'));self.assertFalse(state['running']);self.assertFalse(state['table'])
    candidate=w.prepare()
    self.assertEqual(w.prepare(),candidate)
    with open(etc+'/retire-window-completion.json','wb') as f:f.write(w.manifest.encode(candidate['completion']))
    with open(etc+'/retire-window-approval.json','wb') as f:f.write(b'{}\n')
    with open(etc+'/owner-key.der','wb') as f:f.write(b'fixture')
    result=w.finalize();self.assertEqual(result['oldGeneration'],generation);self.assertFalse(os.path.exists(root+'/retirement-control/in-progress.json'))
if __name__=='__main__':unittest.main()
