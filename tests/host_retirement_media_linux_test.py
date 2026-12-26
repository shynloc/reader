"""Narrow partial-media evidence checks on isolated temporary resources."""
import builtins,io,json,os,sys,tempfile,unittest
from unittest.mock import patch
sys.path.insert(0,'scripts')
import host_retirement_media as m
class PartialMediaTest(unittest.TestCase):
 def test_only_exact_uninstalled_intent_is_retired(self):
  with tempfile.TemporaryDirectory() as directory:
   os.chmod(directory,0o700);g='a'*64;ps='b'*64;ms='c'*64;rs='d'*64;nonce='e'*64
   wp={'generation':g,'ownerPublicKeySha256':'9'*64};policy={'format':'reader-fresh-media-policy/2','generation':g,'volumeName':'media','ownerPublicKeySha256':'9'*64,'sourceSha256':'7'*64}
   mp={'generation':g,'runnerPolicySha256':rs,'volumeName':'media','mediaPath':'/var/lib/docker/volumes/media/_data','mediaDevice':'7','mediaInode':'8','mediaUid':100,'mediaGid':101}
   intent={'format':'reader-fresh-media-intent/1','generation':g,'policySha256':ps,'volumeName':'media','volumeNonce':nonce,'reviewNonce':'1'*64,'reviewSha256':'2'*64}
   created={'format':'reader-fresh-media-created/2','initiallyEmpty':True,'intentSha256':m.sha(m.fresh._canonical(intent)),'mediaDevice':'7','mediaInode':'8','storage':{}}
   media_intent={'format':'reader-host-media-fence-intent/1','generation':g,'policySha256':ms,'runnerPolicySha256':rs,'mediaDevice':'7','mediaInode':'8'}
   with open(directory+'/.lock','wb'):pass
   with open(directory+'/intent.json','w') as f:json.dump(media_intent,f)
   os.chmod(directory+'/.lock',0o600);os.chmod(directory+'/intent.json',0o600)
   os.mkdir(directory+'/fresh',0o700)
   for name in ('.lock','intent.json','created.json'):
    with open(directory+'/fresh/'+name,'wb'):pass
   class Journal:
    def __init__(self):self.directory=os.open(directory+'/fresh',os.O_RDONLY|os.O_DIRECTORY)
    def read(self,n):return {'intent.json':intent,'created.json':created}[n]
    def close(self):os.close(self.directory)
   # Keep the fixture fresh journal outside the media-fence directory view.
   fresh_path=directory+'/fresh';media_path=directory+'/media';os.mkdir(media_path,0o700)
   os.rename(directory+'/.lock',media_path+'/.lock');os.rename(directory+'/intent.json',media_path+'/intent.json')
   with patch.object(m.fresh,'_policy',return_value=(policy,ps)),patch.object(m.media,'_policy',return_value=(mp,ms)),patch.object(m.fresh,'_Journal',Journal),patch.object(m.fresh,'_approved_review'),patch.object(m,'_consumed_media_approval'),patch.object(m.fresh,'_volume',return_value='/fixture'),patch.object(m.fresh,'_private_filesystem_check'),patch.object(m.media,'_open_root_controlled_path',side_effect=lambda _:os.open(media_path,os.O_RDONLY|os.O_DIRECTORY)),patch.object(m,'_alias',return_value=[]),patch.object(m,'verify'):
    self.assertEqual(m.observe(wp,'f'*64,{'mediaVolume':'media','sourceSha256':'7'*64},rs)['mediaInode'],'8')
    with open(media_path+'/installed.json','w') as f:f.write('{}')
    with self.assertRaises(RuntimeError):m.observe(wp,'f'*64,{'mediaVolume':'media','sourceSha256':'7'*64},rs)
 def test_retention_rejects_stacked_mounts_and_alias_change(self):
  with tempfile.TemporaryDirectory() as path:
   os.chown(path,100,101);os.chmod(path,0o700);st=os.stat(path)
   aliases=[{'device':'10','inode':'20'},{'device':'10','inode':'21'}]
   retained={'policy':{'volumeName':'fixture'},'volumeNonce':'a'*64,'storage':{},'mediaDevice':str(st.st_dev),'mediaInode':str(st.st_ino),'mediaUid':100,'mediaGid':101,'aliasIdentities':aliases}
   line='10 1 0:1 / '+path+' rw - ext4 /dev/loop1 rw\n';original=builtins.open;fixture={'mounts':line}
   def opened(name,*args,**kwargs):
    if name=='/proc/self/mountinfo':return io.StringIO(fixture['mounts'])
    return original(name,*args,**kwargs)
   def directory(_):return os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
   with patch.object(m.fresh,'_volume',return_value=path),patch.object(m.fresh,'_private_filesystem_check'),patch.object(m.media,'_open_root_controlled_path',side_effect=directory),patch.object(m,'_alias',return_value=aliases),patch('builtins.open',side_effect=opened):
    m.verify(retained)
    fixture['mounts']=line+line
    with self.assertRaises(RuntimeError):m.verify(retained)
    fixture['mounts']=line;retained['aliasIdentities']=[]
    with self.assertRaises(RuntimeError):m.verify(retained)
if __name__=='__main__':unittest.main()
