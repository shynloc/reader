#!/usr/bin/python3 -I
"""Explicit Owner-reviewed creation and fixed re-observation of a fresh volume.

The old media volume is never modified. This is not a production gate or proof
that later Docker/root activity is constrained. No work runs on import.
"""
import base64
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess

import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_media_mount_audit as mounts
import host_media_quarantine as media
import host_production_runner as runner
import host_quarantine_approval as approval
import host_release_peer as peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_NAME = re.compile(r'^readerwb-media-[a-f0-9]{32}$')
_JOURNAL = '/var/lib/reader-workbench/fresh-media'


class FreshMediaError(RuntimeError):
    pass


def _fail():
    raise FreshMediaError('Fresh reviewed media volume unavailable or uncertain.')


def _canonical(value):
    return json.dumps(value,sort_keys=True,separators=(',', ':'),ensure_ascii=True).encode('ascii') + b'\n'


def _policy():
    raw = approval._read_file('fresh-media.json', 0o600, 8192)
    value = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    fields = {'format','generation','volumeName','sourceSha256','ownerPublicKeySha256'}
    if type(value) is not dict: _fail()
    if value.get('format') == 'reader-fresh-media-policy/2':
        fields.add('capacityBytes')
        if type(value.get('capacityBytes')) is not int or not 1024**3 <= value['capacityBytes'] <= 64*1024**3 or value['capacityBytes'] % (1024**2): _fail()
    elif value.get('format') != 'reader-fresh-media-policy/1': _fail()
    if (set(value) != fields
            or any(type(value[k]) is not str or not _HASH.fullmatch(value[k]) for k in ('generation','sourceSha256','ownerPublicKeySha256'))
            or type(value['volumeName']) is not str or not _NAME.fullmatch(value['volumeName'])): _fail()
    return value, hashlib.sha256(raw).hexdigest()


class _Journal:
    def __init__(self):
        self.directory = media._open_root_controlled_path(_JOURNAL)
        try:
            self.ident = backup._id(backup._dir(self.directory, True))
            self.mount = backup._mount(self.directory)
            self.lock = os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=self.directory)
            self.lock_id = backup._id(backup._file(self.lock,0o600,True))
            fcntl.flock(self.lock,fcntl.LOCK_EX|fcntl.LOCK_NB); self.check()
        except BaseException:
            if hasattr(self,'lock'): os.close(self.lock)
            os.close(self.directory); raise

    def check(self):
        if (backup._id(backup._dir(self.directory,True)) != self.ident or backup._mount(self.directory) != self.mount
                or backup._id(os.stat(_JOURNAL,follow_symlinks=False)) != self.ident
                or backup._id(backup._file(self.lock,0o600,True)) != self.lock_id
                or backup._id(os.stat('.lock',dir_fd=self.directory,follow_symlinks=False)) != self.lock_id): _fail()

    def write(self, name, value):
        if name not in ('intent.json','created.json'): _fail()
        self.check(); data = _canonical(value)
        if len(data) > 8192: _fail()
        fd = os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=self.directory)
        try:
            view = memoryview(data)
            while view:
                n = os.write(fd,view)
                if n <= 0: _fail()
                view = view[n:]
            backup._file(fd,0o600); os.fsync(fd)
        finally: os.close(fd)
        os.fsync(self.directory); self.check()

    def read(self, name):
        if name not in ('intent.json','created.json'): _fail()
        self.check(); fd = os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=self.directory)
        try:
            before = backup._file(fd,0o600,limit=8192); raw = backup._read(fd,before)
            if (backup._content_id(os.fstat(fd)) != backup._content_id(before)
                    or backup._content_id(os.stat(name,dir_fd=self.directory,follow_symlinks=False)) != backup._content_id(before)): _fail()
            value = json.loads(raw.decode('ascii'),object_pairs_hook=writer._unique)
            if raw != _canonical(value): _fail()
            return value
        finally: os.close(fd)

    def close(self):
        os.close(self.lock); os.close(self.directory)


def _volume(name, nonce):
    raw = docker._exec(['volume','inspect','--format','{{json .}}',name])
    item = json.loads(raw,object_pairs_hook=writer._unique)
    path = '/var/lib/docker/volumes/' + name + '/_data'
    if (type(item) is not dict or item.get('Name') != name or item.get('Driver') != 'local'
            or item.get('Scope') != 'local' or item.get('Mountpoint') != path
            or item.get('Options') not in (None,{}) or item.get('Labels') != {'reader.fresh-media':nonce}
            or os.path.realpath(path) != path): _fail()
    return path


def _exec_checked(arguments, pass_fds=()):
    result = subprocess.run(arguments, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=180, check=False,
                            pass_fds=pass_fds, env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','LANG':'C','LC_ALL':'C'})
    if result.returncode != 0 or len(result.stdout) > 4096: _fail()
    return result.stdout.decode('ascii').strip()


def _image_directory():
    fd = media._open_root_controlled_path('/var/lib/reader-workbench/media-images')
    info = os.fstat(fd)
    if info.st_uid != 0 or info.st_gid != 0 or stat.S_IMODE(info.st_mode) != 0o700 or not backup._known_xattrs(fd):
        os.close(fd); _fail()
    return fd


def _image_name(policy):
    return policy['volumeName'] + '.ext4'


def _image_path(policy):
    return '/var/lib/reader-workbench/media-images/' + _image_name(policy)


def _image_check(fd, policy):
    info = os.fstat(fd)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_gid != 0 or
            stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or
            info.st_size != policy['capacityBytes'] or not backup._known_xattrs(fd)): _fail()
    return info


def _filesystem_uuid(fd):
    value = _exec_checked(['/usr/sbin/blkid','-p','-s','UUID','-o','value','/proc/self/fd/'+str(fd)], (fd,))
    if not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', value): _fail()
    return value


def _private_filesystem_create(policy, path):
    """Create one signed-capacity ext4 image; never adopt or replace one.

    The volume parent is made private before the image mount, so pre-existing
    host service namespaces cannot inherit it. Host root and Docker remain
    trusted. Any partial failure retains the intent and all resources.
    """
    directory = _image_directory(); fd = None
    try:
        name = _image_name(policy)
        fd = os.open(name,os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory)
        os.fchown(fd,0,0);os.fchmod(fd,0o600);os.ftruncate(fd,policy['capacityBytes']);os.fsync(fd);os.fsync(directory)
        before = _image_check(fd, policy)
        _exec_checked(['/usr/sbin/mkfs.ext4','-q','-F','-E','lazy_itable_init=0,lazy_journal_init=0','/proc/self/fd/'+str(fd)],(fd,))
        os.fsync(fd); image = _image_check(fd,policy); uuid = _filesystem_uuid(fd)
        if (before.st_dev,before.st_ino)!=(image.st_dev,image.st_ino): _fail()
        parent = os.path.dirname(path)
        if media._has_exact_mount(parent) or media._has_exact_mount(path): _fail()
        _exec_checked(['/usr/bin/mount','--bind',parent,parent])
        _exec_checked(['/usr/bin/mount','--make-private',parent])
        _exec_checked(['/usr/bin/mount','-t','ext4','-o','loop,nodev,nosuid,noexec','/proc/self/fd/'+str(fd),path],(fd,))
        media._private_mount_topology(path)
        root = media._open_root_controlled_path(path)
        try:
            if sorted(os.listdir(root)) != ['lost+found']: _fail()
            os.rmdir('lost+found',dir_fd=root);os.fchown(root,100,101);os.fchmod(root,0o700);os.fsync(root)
        finally: os.close(root)
        facts={'backingDevice':str(image.st_dev),'backingInode':str(image.st_ino),'filesystemUuid':uuid,'capacityBytes':policy['capacityBytes']}
        _private_filesystem_check(policy,path,facts)
        return facts
    finally:
        if fd is not None:os.close(fd)
        os.close(directory)


def _private_filesystem_check(policy,path,facts):
    if type(facts) is not dict or set(facts)!={'backingDevice','backingInode','filesystemUuid','capacityBytes'} or facts['capacityBytes']!=policy['capacityBytes']: _fail()
    directory=_image_directory()
    try:
        fd=os.open(_image_name(policy),os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=directory)
        try:
            info=_image_check(fd,policy)
            if str(info.st_dev)!=facts['backingDevice'] or str(info.st_ino)!=facts['backingInode'] or _filesystem_uuid(fd)!=facts['filesystemUuid']: _fail()
            rows=[line.split() for line in _exec_checked(['/usr/bin/findmnt','-n','-o','SOURCE,FSTYPE,UUID','--target',path]).splitlines()]
            if len(rows) not in (1,2) or any(len(row)!=3 or not re.fullmatch(r'/dev/loop[0-9]+',row[0]) or row[1:]!=['ext4',facts['filesystemUuid']] for row in rows) or any(row!=rows[0] for row in rows): _fail()
            fields=rows[0]
            backing=_exec_checked(['/usr/sbin/losetup','-n','-O','BACK-FILE',fields[0]])
            expected=_image_path(policy)
            if backing!=expected or (os.stat(backing,follow_symlinks=False).st_dev,os.stat(backing,follow_symlinks=False).st_ino)!=(info.st_dev,info.st_ino): _fail()
            # During a live fence the reviewed read-only bind is stacked on
            # this ext4 mount. Accept only these two private views of exactly
            # the same device; unrelated or nested mounts still refuse.
            current=os.stat(path,follow_symlinks=False).st_dev; expected_dev='%d:%d'%(os.major(current),os.minor(current)); found=0
            with open('/proc/self/mountinfo','rt',encoding='ascii') as mounts:
                for line in mounts:
                    parts=line.split(' ')
                    if len(parts)<10 or '-' not in parts: _fail()
                    sep=parts.index('-'); point=re.sub(r'\\([0-7]{3})',lambda m:chr(int(m.group(1),8)),parts[4])
                    if point.startswith(path+'/'): _fail()
                    if point==path:
                        found+=1
                        if parts[2]!=expected_dev or any(x.startswith(('shared:','master:','propagate_from:')) for x in parts[6:sep]): _fail()
            if found not in (1,2): _fail()
        finally:os.close(fd)
    finally:os.close(directory)


def _approved_review(policy, policy_hash, expected_nonce, expected_hash):
    public_key = approval._read_file('owner-key.der',0o644,44)
    if len(public_key) != 44 or not public_key.startswith(approval._KEY_PREFIX) or hashlib.sha256(public_key).hexdigest() != policy['ownerPublicKeySha256']: _fail()
    raw = approval._read_file('fresh-media-approval.json',0o600,8192)
    review = json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    keys = {'format','scope','generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256','nonce','issuedAtMs','expiresAtMs','signature'}
    if (type(review) is not dict or set(review) != keys or review['format'] != 'reader-host-quarantine-review/1'
            or review['scope'] != 'media-provision' or review['generation'] != policy['generation']
            or review['writerPolicySha256'] != policy_hash or review['pgPolicySha256'] != policy_hash
            or review['ownerPublicKeySha256'] != policy['ownerPublicKeySha256'] or review['nonce'] != expected_nonce
            or type(review['signature']) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{86}',review['signature'])
            or type(review['issuedAtMs']) is not int or type(review['expiresAtMs']) is not int
            or review['expiresAtMs'] <= review['issuedAtMs'] or review['expiresAtMs']-review['issuedAtMs'] > approval._MAX_TTL): _fail()
    signature = base64.urlsafe_b64decode(review['signature']+'==')
    if len(signature) != 64 or base64.urlsafe_b64encode(signature).decode('ascii').rstrip('=') != review['signature']: _fail()
    signed = approval._DOMAIN + approval._canonical({key:value for key,value in review.items() if key != 'signature'})
    if hashlib.sha256(signed+signature).hexdigest() != expected_hash: _fail()
    approval._signature(signed,signature,public_key)
    replay = approval._ReplayStore()
    try:
        records, _, _, _ = replay.read_all(policy['ownerPublicKeySha256'])
        matching = [item for item in records if item['scope'] == 'media-provision' and item['nonce'] == expected_nonce
                    and item['reviewSha256'] == expected_hash and review['issuedAtMs'] <= item['observedAtMs'] < review['expiresAtMs']]
        if len(matching) != 1: _fail()
    finally: replay.close()


def create_reviewed_fresh_media_volume():
    """Create exactly one new, empty local volume after independent approval.

    Incomplete intent or existing volume always stops; never deletes, adopts,
    resets or overwrites a volume. The source archive is not opened here.
    """
    peer._host_namespace(); backup._security_visibility()
    policy, digest = _policy(); journal = _Journal()
    try:
        if sorted(os.listdir(journal.directory)) != ['.lock']: _fail()
        result = approval.consume_host_approval('media-provision',policy['generation'],digest,digest,policy['ownerPublicKeySha256'])
        if not result.get('reviewConsumed') or not _HASH.fullmatch(result.get('reviewSha256','')) or not _HASH.fullmatch(result.get('nonce','')): _fail()
        if _policy() != (policy,digest): _fail()
        nonce = os.urandom(32).hex()
        intent = {'format':'reader-fresh-media-intent/1','generation':policy['generation'],'policySha256':digest,
                  'volumeName':policy['volumeName'],'sourceSha256':policy['sourceSha256'],'volumeNonce':nonce,
                  'reviewNonce':result['nonce'],'reviewSha256':result['reviewSha256']}
        journal.write('intent.json',intent)
        listed = docker._exec(['volume','ls','--quiet']).splitlines()
        if len(listed) > 100000 or policy['volumeName'] in listed: _fail()
        output = docker._exec(['volume','create','--driver','local','--label','reader.fresh-media='+nonce,policy['volumeName']]).strip()
        if output != policy['volumeName']: _fail()
        path = _volume(policy['volumeName'],nonce)
        storage = None
        if policy['format'] == 'reader-fresh-media-policy/2':
            original = media._open_root_controlled_path(path)
            try:
                if os.fstat(original).st_uid != 0 or os.listdir(original): _fail()
            finally: os.close(original)
            storage = _private_filesystem_create(policy,path)
        fd = media._open_root_controlled_path(path)
        try:
            before = os.fstat(fd)
            expected_uid = 100 if storage is not None else 0
            if not stat.S_ISDIR(before.st_mode) or before.st_uid != expected_uid or os.listdir(fd) or not backup._known_xattrs(fd): _fail()
            backup._mount(fd,('ext4','xfs'))
            os.fchown(fd,100,101); os.fchmod(fd,0o700); os.fsync(fd)
            after = os.fstat(fd)
            if ((after.st_dev,after.st_ino) != (before.st_dev,before.st_ino) or after.st_uid != 100 or after.st_gid != 101
                    or stat.S_IMODE(after.st_mode) != 0o700 or os.listdir(fd) or not backup._known_xattrs(fd)): _fail()
            if _volume(policy['volumeName'],nonce) != path or _policy() != (policy,digest): _fail()
            record={'format':'reader-fresh-media-created/2' if storage is not None else 'reader-fresh-media-created/1',
                    'intentSha256':hashlib.sha256(_canonical(intent)).hexdigest(),
                    'mediaDevice':str(after.st_dev),'mediaInode':str(after.st_ino),'initiallyEmpty':True}
            if storage is not None: record['storage']=storage
            journal.write('created.json',record)
        finally: os.close(fd)
        return {'created':True,'generation':policy['generation'],'volumeName':policy['volumeName'],
                'sourceSha256':policy['sourceSha256'],'gateOpened':False,'mayCommit':False}
    finally: journal.close()


def require_fresh_media_volume():
    """Re-read fixed native records and the exact active runner mount binding."""
    peer._host_namespace(); backup._security_visibility()
    policy, digest = _policy(); journal = _Journal()
    try:
        if sorted(os.listdir(journal.directory)) != ['.lock','created.json','intent.json']: _fail()
        intent, created = journal.read('intent.json'), journal.read('created.json')
        fields = {'format','generation','policySha256','volumeName','sourceSha256','volumeNonce','reviewNonce','reviewSha256'}
        created_fields={'format','intentSha256','mediaDevice','mediaInode','initiallyEmpty'}
        if policy['format']=='reader-fresh-media-policy/2':created_fields.add('storage')
        if (type(intent) is not dict or set(intent) != fields or intent['format'] != 'reader-fresh-media-intent/1'
                or intent['generation'] != policy['generation'] or intent['policySha256'] != digest
                or intent['volumeName'] != policy['volumeName'] or intent['sourceSha256'] != policy['sourceSha256']
                or any(type(intent[k]) is not str or not _HASH.fullmatch(intent[k]) for k in ('volumeNonce','reviewNonce','reviewSha256'))
                or type(created) is not dict or set(created) != created_fields
                or created['format'] != ('reader-fresh-media-created/2' if policy['format']=='reader-fresh-media-policy/2' else 'reader-fresh-media-created/1') or created['initiallyEmpty'] is not True
                or created['intentSha256'] != hashlib.sha256(_canonical(intent)).hexdigest()
                or any(type(created[k]) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}',created[k]) for k in ('mediaDevice','mediaInode'))): _fail()
        _approved_review(policy,digest,intent['reviewNonce'],intent['reviewSha256'])
        path = _volume(policy['volumeName'],intent['volumeNonce'])
        if policy['format']=='reader-fresh-media-policy/2': _private_filesystem_check(policy,path,created['storage'])
        observed = os.stat(path,follow_symlinks=False)
        if (str(observed.st_dev) != created['mediaDevice'] or str(observed.st_ino) != created['mediaInode']
                or observed.st_uid != 100 or observed.st_gid != 101 or stat.S_IMODE(observed.st_mode) != 0o700): _fail()
        config, config_hash, wp, _ = runner._config()
        if (config['format'] != 'reader-production-runner/4' or config['generation'] != policy['generation']
                or config['mediaVolume'] != policy['volumeName'] or config['sourceSha256'] != policy['sourceSha256']
                or wp['ownerPublicKeySha256'] != policy['ownerPublicKeySha256']): _fail()
        audit = mounts.inspect_reviewed_media_mounts(require_alias_ready=True)
        if audit['generation'] != policy['generation'] or audit['runnerPolicySha256'] != config_hash: _fail()
        if _policy() != (policy,digest): _fail()
        journal.check()
        return {'format':'reader-fresh-media-observation/1','generation':policy['generation'],'runnerPolicySha256':config_hash,
                'volumeName':policy['volumeName'],'mediaDevice':created['mediaDevice'],'mediaInode':created['mediaInode'],
                'sourceSha256':policy['sourceSha256'],'reviewedRunnerRunning':audit['runnerRunning'],
                'runnerPid':audit['runnerPid'],'runnerStartTicks':audit['runnerStartTicks'],
                'freshTargetVerified':True,'continuousFenceVerified':False,'mayCommit':False}
    finally: journal.close()


def require_isolated_media_for_cutover(expected_generation, expected_volume):
    """Independently re-observe the signed private filesystem before web start."""
    peer._host_namespace();backup._security_visibility()
    policy,digest=_policy(); journal=_Journal()
    try:
        if policy['format']!='reader-fresh-media-policy/2' or policy['generation']!=expected_generation or policy['volumeName']!=expected_volume: _fail()
        if sorted(os.listdir(journal.directory))!=['.lock','created.json','intent.json']: _fail()
        intent,created=journal.read('intent.json'),journal.read('created.json')
        if (type(intent) is not dict or set(intent)!={'format','generation','policySha256','volumeName','sourceSha256','volumeNonce','reviewNonce','reviewSha256'}
                or intent.get('format')!='reader-fresh-media-intent/1' or intent.get('generation')!=policy['generation']
                or intent.get('policySha256')!=digest or intent.get('volumeName')!=policy['volumeName'] or intent.get('sourceSha256')!=policy['sourceSha256']
                or any(type(intent.get(k)) is not str or not _HASH.fullmatch(intent[k]) for k in ('volumeNonce','reviewNonce','reviewSha256'))
                or type(created) is not dict or set(created)!={'format','intentSha256','mediaDevice','mediaInode','initiallyEmpty','storage'}
                or created.get('format')!='reader-fresh-media-created/2' or created.get('initiallyEmpty') is not True
                or created.get('intentSha256')!=hashlib.sha256(_canonical(intent)).hexdigest()): _fail()
        _approved_review(policy,digest,intent['reviewNonce'],intent['reviewSha256'])
        path=_volume(policy['volumeName'],intent['volumeNonce']);_private_filesystem_check(policy,path,created['storage'])
        observed=os.stat(path,follow_symlinks=False)
        if (str(observed.st_dev)!=created['mediaDevice'] or str(observed.st_ino)!=created['mediaInode'] or
                observed.st_uid!=100 or observed.st_gid!=101 or stat.S_IMODE(observed.st_mode)!=0o700): _fail()
        if _policy()!=(policy,digest): _fail()
        journal.check()
        return {'format':'reader-isolated-media-cutover-observation/1','generation':policy['generation'],
                'volumeName':policy['volumeName'],'mediaDevice':created['mediaDevice'],'mediaInode':created['mediaInode'],
                'filesystemUuid':created['storage']['filesystemUuid']}
    finally:journal.close()


def preflight_isolated_media():
    """Read-only target and process audit while the old Reader still runs."""
    stage='policy'
    try:
        policy,_=_policy()
        stage='media-identity'
        before=require_isolated_media_for_cutover(policy['generation'],policy['volumeName'])
        path='/var/lib/docker/volumes/'+policy['volumeName']+'/_data'
        import host_media_process_audit as processes
        stage='inventory'
        device,dirs,files=processes._inventory(path);dev,root=processes._volume_root(path)
        if dev!='%d:%d'%(os.major(device),os.minor(device)): _fail()
        stage='process-access'
        processes._scan_processes_stably(device,dirs,files,dev,root,os.stat('/proc/self/ns/mnt').st_ino)
        stage='reobserve'
        if (device,dirs,files)!=processes._inventory(path) or before!=require_isolated_media_for_cutover(policy['generation'],policy['volumeName']): _fail()
        return {'format':'reader-isolated-media-preflight/1','ok':True,'generation':policy['generation'],'volumeName':policy['volumeName'],'gateOpened':False}
    except Exception:
        return {'format':'reader-isolated-media-preflight/1','ok':False,'stage':stage,'gateOpened':False}
