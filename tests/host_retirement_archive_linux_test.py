"""Isolated Linux-only inode and restart behavior; no host resources."""
import os,sys,tempfile,unittest
from unittest.mock import patch
sys.path.insert(0,'scripts')
import host_retirement_archive as archive
import host_retirement_control as control
class ArchiveTest(unittest.TestCase):
 def test_rename_resume_and_preserve_inodes(self):
  with tempfile.TemporaryDirectory() as root:
   os.chmod(root,0o700);os.mkdir(root+'/original',0o700);os.mkdir(root+'/saved',0o700)
   with open(root+'/original/.lock','wb'):pass
   os.chmod(root+'/original/.lock',0o600)
   with open(root+'/original/reader.dump','wb') as f:f.write(b'fixture only')
   os.chmod(root+'/original/reader.dump',0o600)
   parent=os.open(root,os.O_RDONLY|os.O_DIRECTORY);saved=os.open(root+'/saved',os.O_RDONLY|os.O_DIRECTORY)
   try:
    expected=archive.directory(parent,'original')
    self.assertEqual(archive.move_directory(parent,saved,expected),'archived')
    self.assertEqual(archive.directory(saved,'original'),expected)
    archive.create_fresh_directory(parent,'original')
    self.assertEqual(archive.move_directory(parent,saved,expected),'already-archived')
    with open(root+'/original/unexpected','wb') as f:f.write(b'x')
    with self.assertRaises(RuntimeError):archive.move_directory(parent,saved,expected)
   finally:os.close(saved);os.close(parent)
 def test_guard_blocks_other_entries_and_persistent_marker(self):
  with tempfile.TemporaryDirectory() as root:
   os.chmod(root,0o700)
   def opened(path):return os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
   with patch.object(control,'_ROOT',root),patch.object(control.paths,'_open_root_controlled_path',opened),patch.object(control.backup,'_mount',return_value=('fixture',)):
    control.provision()
    with control.Guard():
     with self.assertRaises(BlockingIOError):
      with control.Guard(exclusive=True):pass
    marker=root+'/retirement-control/in-progress.json'
    with open(marker,'wb') as f:f.write(b'fixture')
    os.chmod(marker,0o600)
    with self.assertRaises(control.RetirementBlocked):
     with control.Guard():pass
    with control.Guard(exclusive=True,allow_marker=True):pass
if __name__=='__main__':unittest.main()
