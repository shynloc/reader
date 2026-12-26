"""Crash-classifiable, inode-preserving archive primitives; no entrypoint.

All authorization and live-state checks remain mandatory in the caller. These
functions do not create a retirement approval or release a maintenance fence.
"""
import ctypes,errno,hashlib,os,re,stat
import host_hba_backup as backup
import host_media_quarantine as paths
NAME=re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,180}$')
def fail():raise RuntimeError('Archive identity changed; preserve retirement block.')
def _sha(fd,size):
 h=hashlib.sha256();os.lseek(fd,0,os.SEEK_SET);remaining=size
 while remaining:
  b=os.read(fd,min(1048576,remaining))
  if not b:fail()
  h.update(b);remaining-=len(b)
 if os.read(fd,1):fail()
 return h.hexdigest()
def _file(parent,name):
 if not NAME.fullmatch(name) and name!='.lock':fail()
 fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=parent)
 try:
  st=os.fstat(fd)
  if not stat.S_ISREG(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or st.st_nlink!=1 or st.st_mode&0o022 or st.st_size>16*1024**3 or not backup._known_xattrs(fd):fail()
  digest=_sha(fd,st.st_size)
  if backup._content_id(os.fstat(fd))!=backup._content_id(st) or backup._content_id(os.stat(name,dir_fd=parent,follow_symlinks=False))!=backup._content_id(st):fail()
  return {'name':name,'device':str(st.st_dev),'inode':str(st.st_ino),'mode':stat.S_IMODE(st.st_mode),'size':st.st_size,'sha256':digest}
 finally:os.close(fd)
def directory(root,name):
 if not NAME.fullmatch(name):fail()
 d=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=root)
 try:
  st=backup._dir(d,True);names=sorted(os.listdir(d))
  if len(names)>10000:fail()
  files=[_file(d,n) for n in names]
  if sorted(os.listdir(d))!=names or backup._id(os.fstat(d))!=backup._id(st) or backup._id(os.stat(name,dir_fd=root,follow_symlinks=False))!=backup._id(st):fail()
  return {'name':name,'device':str(st.st_dev),'inode':str(st.st_ino),'mode':stat.S_IMODE(st.st_mode),'files':files}
 finally:os.close(d)
def file(parent,name):return _file(parent,name)
def _rename_noreplace(srcfd,src,dstfd,dst):
 if not NAME.fullmatch(src) or not NAME.fullmatch(dst):fail()
 if os.fstat(srcfd).st_dev!=os.fstat(dstfd).st_dev:fail()
 libc=ctypes.CDLL(None,use_errno=True)
 if not hasattr(libc,'renameat2'):fail()
 result=libc.renameat2(ctypes.c_int(srcfd),ctypes.c_char_p(os.fsencode(src)),ctypes.c_int(dstfd),ctypes.c_char_p(os.fsencode(dst)),ctypes.c_uint(1))
 if result!=0:fail()
 os.fsync(srcfd);os.fsync(dstfd)
def move_directory(root,archive,expected):
 name=expected['name']
 try:current=directory(root,name)
 except FileNotFoundError:current=None
 try:saved=directory(archive,name)
 except FileNotFoundError:saved=None
 if saved is not None:
  if saved!=expected:fail()
  if current is not None:
   had_lock=any(x['name']=='.lock' for x in expected['files'])
   valid=(len(current['files'])==1 and current['files'][0]['name']=='.lock' and current['files'][0]['size']==0) if had_lock else current['files']==[]
   if current['inode']==expected['inode'] or not valid:fail()
  return 'already-archived'
 if current!=expected:fail()
 _rename_noreplace(root,name,archive,name)
 if directory(archive,name)!=expected:fail()
 return 'archived'
def move_file(parent,archive,expected):
 name=expected['name']
 try:current=file(parent,name)
 except FileNotFoundError:current=None
 try:saved=file(archive,name)
 except FileNotFoundError:saved=None
 if saved is not None:
  if saved!=expected or current is not None:fail()
  return 'already-archived'
 if current!=expected:fail()
 _rename_noreplace(parent,name,archive,name)
 if file(archive,name)!=expected:fail()
 return 'archived'
def create_fresh_directory(root,name):
 if not NAME.fullmatch(name):fail()
 try:os.mkdir(name,0o700,dir_fd=root);os.fsync(root)
 except FileExistsError:pass
 d=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=root)
 try:
  backup._dir(d,True)
  try:
   fd=os.open('.lock',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=d)
   try:os.fsync(fd)
   finally:os.close(fd)
   os.fsync(d)
  except FileExistsError:pass
  if os.listdir(d)!=['.lock'] or _file(d,'.lock')['size']!=0:fail()
 finally:os.close(d)

def create_empty_directory(root,name):
 if not NAME.fullmatch(name):fail()
 try:os.mkdir(name,0o700,dir_fd=root);os.fsync(root)
 except FileExistsError:pass
 d=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=root)
 try:
  backup._dir(d,True)
  if os.listdir(d):fail()
 finally:os.close(d)
