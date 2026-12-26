"""Global cross-generation exclusion. A marker survives interrupted retirement."""
import fcntl,os,stat
import host_hba_backup as backup
import host_media_quarantine as paths
_ROOT='/var/lib/reader-workbench'
class RetirementBlocked(RuntimeError):pass
def _fail():raise RetirementBlocked('Window retirement or control unavailable.')
def provision():
 parent=paths._open_root_controlled_path(_ROOT)
 try:
  backup._dir(parent)
  try:os.mkdir('retirement-control',0o700,dir_fd=parent);os.fsync(parent)
  except FileExistsError:pass
  d=os.open('retirement-control',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=parent)
  try:
   backup._dir(d,True)
   try:
    f=os.open('.lock',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=d)
    try:os.fsync(f)
    finally:os.close(f)
    os.fsync(d)
   except FileExistsError:pass
   fd=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=d)
   try:backup._file(fd,0o600,True)
   finally:os.close(fd)
   if set(os.listdir(d))- {'.lock'}:_fail()
  finally:os.close(d)
 finally:os.close(parent)
class Guard:
 def __init__(self,exclusive=False,allow_marker=False):self.exclusive=exclusive;self.allow_marker=allow_marker;self.d=None;self.lock=None
 def __enter__(self):
  self.d=paths._open_root_controlled_path(_ROOT+'/retirement-control')
  try:
   self.identity=backup._id(backup._dir(self.d,True));self.mount=backup._mount(self.d,('ext4','xfs'))
   self.lock=os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=self.d);self.lock_id=backup._id(backup._file(self.lock,0o600,True))
   fcntl.flock(self.lock,(fcntl.LOCK_EX if self.exclusive else fcntl.LOCK_SH)|fcntl.LOCK_NB);self.check();return self
  except BaseException:self.__exit__(None,None,None);raise
 def check(self):
  if backup._id(backup._dir(self.d,True))!=self.identity or backup._mount(self.d,('ext4','xfs'))!=self.mount or backup._id(os.stat(_ROOT+'/retirement-control',follow_symlinks=False))!=self.identity or backup._id(backup._file(self.lock,0o600,True))!=self.lock_id or backup._id(os.stat('.lock',dir_fd=self.d,follow_symlinks=False))!=self.lock_id:_fail()
  if not self.allow_marker:
   try:os.stat('in-progress.json',dir_fd=self.d,follow_symlinks=False)
   except FileNotFoundError:return
   _fail()
 def __exit__(self,*_):
  if self.lock is not None:os.close(self.lock);self.lock=None
  if self.d is not None:os.close(self.d);self.d=None
