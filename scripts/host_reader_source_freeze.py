#!/usr/bin/python3 -I
"""Maintain a live Reader source snapshot while exporting a private PG dump.

One fixed reviewed postgres container is addressed through its local socket.
The service owns a single exporting transaction with SHARE locks; losing that
connection invalidates the dump capability. It never pauses cron, publishes,
starts the new database, switches traffic or changes existing data. The source
superuser/root administrator is trusted not to bypass the locks, directly call
nextval, change DDL or pass privileged connections during the window.
"""
import fcntl
import hashlib
import json
import os
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import time
from datetime import datetime, timezone

import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_media_quarantine as media
import host_quarantine_approval as approval
import host_release_peer as peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$')
_SNAPSHOT = re.compile(r'^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+$')
_DIGITS = re.compile(r'^[1-9][0-9]{0,19}$')
_UUID = re.compile(r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
_INPUT = '/var/lib/reader-workbench/reader-clone-input'
_SOCKET_DIR = '/run/reader-workbench/source-freeze'
_SOCKET = _SOCKET_DIR + '/control.sock'
_TABLES = ('topics','digests','digest_items','generation_runs','page_views','page_dwells')
_SEQUENCES = ('topics_id_seq','digests_id_seq','digest_items_id_seq','generation_runs_id_seq','page_views_id_seq','page_dwells_id_seq')
_MAX_DUMP = 8 * 1024 * 1024 * 1024


class ReaderFreezeError(RuntimeError):
    pass


def _fail():
    raise ReaderFreezeError('Reviewed Reader source snapshot unavailable or lock lost.')


def _json(value):
    return (json.dumps(value,sort_keys=True,separators=(',', ':'),ensure_ascii=True)+'\n').encode('ascii')


def _now():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')


_LOCK_SHA = hashlib.sha256(_json({'format':'reader-source-lock-set/1','tables':sorted(_TABLES)})).hexdigest()


def _policy():
    raw = approval._read_file('reader-freeze.json',0o600,8192)
    value = json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique)
    keys = {'format','generation','windowGeneration','sourceContainerId','sourceContainerName','sourceImage','sourceVolumeName',
            'databaseOid','systemIdentifier','ownerPublicKeySha256'}
    if (type(value) is not dict or set(value) != keys or value['format'] != 'reader-source-freeze-policy/1'
            or any(type(value[k]) is not str or not _HASH.fullmatch(value[k]) for k in ('generation','sourceContainerId','ownerPublicKeySha256'))
            or any(type(value[k]) is not str or not _NAME.fullmatch(value[k]) for k in ('sourceContainerName','sourceVolumeName'))
            or type(value['sourceImage']) is not str or not re.fullmatch(r'sha256:[a-f0-9]{64}',value['sourceImage'])
            or type(value['windowGeneration']) is not str or not _UUID.fullmatch(value['windowGeneration'])
            or any(type(value[k]) is not str or not _DIGITS.fullmatch(value[k]) for k in ('databaseOid','systemIdentifier'))): _fail()
    return value,hashlib.sha256(raw).hexdigest()


def _container(policy):
    fmt = ('{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}'
           '\t{{json .State.Pid}}\t{{json .Mounts}}')
    parts = docker._exec(['container','inspect','--format',fmt,policy['sourceContainerId']]).rstrip('\n').split('\t')
    if len(parts) != 6: _fail()
    ident,name,image,running,pid,mounts = [json.loads(part) for part in parts]
    if (ident != policy['sourceContainerId'] or name != '/'+policy['sourceContainerName'] or image != policy['sourceImage']
            or running is not True or type(pid) is not int or pid <= 1 or type(mounts) is not list): _fail()
    selected = [m for m in mounts if type(m) is dict and m.get('Destination') == '/var/lib/postgresql/data']
    if len(selected) != 1 or selected[0].get('Type') != 'volume' or selected[0].get('Name') != policy['sourceVolumeName'] or selected[0].get('RW') is not True: _fail()
    expected='/var/lib/docker/volumes/'+policy['sourceVolumeName']+'/_data'
    volume=json.loads(docker._exec(['volume','inspect','--format','{{json .Mountpoint}}',policy['sourceVolumeName']]).strip())
    if volume!=expected or selected[0].get('Source')!=expected or os.path.realpath(expected)!=expected: _fail()
    host=os.stat(expected,follow_symlinks=False); inside=os.stat('/proc/%d/root/var/lib/postgresql/data' % pid)
    if not stat.S_ISDIR(host.st_mode) or (host.st_dev,host.st_ino)!=(inside.st_dev,inside.st_ino): _fail()
    return pid,str(peer._start_ticks(pid)),str(host.st_dev),str(host.st_ino)


def _docker_exec(policy, command):
    docker._socket()
    return ['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null','exec','--interactive',
            '--user','70:70',policy['sourceContainerId'],*command]


def _env():
    return {'PATH':'/usr/bin:/bin','DOCKER_CONFIG':'/dev/null','LANG':'C','LC_ALL':'C'}


def _sequence_sql():
    return ','.join("'%s',(SELECT last_value::text||':'||is_called::text FROM public.\"%s\")" % (name,name) for name in _SEQUENCES)


def _query(export):
    tables = ','.join("'%s'" % item for item in _TABLES)
    snapshot = ",'snapshotId',pg_export_snapshot()" if export else ''
    return ("SELECT json_build_object('backendPid',pg_backend_pid(),"
            "'backendStart',(SELECT backend_start::text FROM pg_catalog.pg_stat_activity WHERE pid=pg_backend_pid()),"
            "'backendStartEpochMicros',(SELECT (extract(epoch FROM backend_start)*1000000)::numeric(30,0)::text FROM pg_catalog.pg_stat_activity WHERE pid=pg_backend_pid()),"
            "'databaseOid',(SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()),"
            "'systemIdentifier',(SELECT system_identifier::text FROM pg_catalog.pg_control_system()),"
            "'databaseName',current_database(),'userName',current_user,'inRecovery',pg_is_in_recovery(),"
            "'serverVersion',current_setting('server_version_num')::int,"
            "'unsupportedRoles',(SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname<>'reader' AND left(rolname,3)<>'pg_'),"
            "'readerRoleProblem',NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='reader' AND rolsuper AND rolcanlogin AND rolinherit AND rolcreaterole AND rolcreatedb AND rolreplication AND rolbypassrls AND rolconnlimit=-1 AND rolvaliduntil IS NULL AND rolconfig IS NULL),"
            "'readerMemberships',(SELECT count(*) FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.rolname='reader' WHERE m.roleid=r.oid OR m.member=r.oid),"
            "'databaseAclProblem',(SELECT d.datdba<>r.oid OR (d.datacl IS NOT NULL AND d.datacl<>pg_catalog.acldefault('d',d.datdba)) FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname='reader' WHERE d.datname=current_database()),"
            "'roleSettings',(SELECT count(*) FROM pg_catalog.pg_db_role_setting s WHERE s.setdatabase IN (0,(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database())) AND s.setrole IN (0,(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='reader'))),"
            "'tables',(SELECT json_agg(c.relname ORDER BY c.relname COLLATE \"C\") FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p')),"
            "'sequenceNames',(SELECT json_agg(c.relname ORDER BY c.relname COLLATE \"C\") FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='S'),"
            "'otherRelations',(SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname<>'public' AND n.nspname<>'information_schema' AND left(n.nspname,3)<>'pg_' AND c.relkind IN ('r','p','S','f','m')),"
            "'unsupportedRelations',(SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('f','m')),"
            "'largeObjects',(SELECT count(*) FROM pg_catalog.pg_largeobject_metadata),"
            "'shareLocks',(SELECT count(*) FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_class c ON c.oid=l.relation JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE l.pid=pg_backend_pid() AND l.locktype='relation' AND l.mode='ShareLock' AND l.granted AND n.nspname='public' AND c.relname IN ("+tables+")),"
            "'sequences',json_build_object("+_sequence_sql()+")"+snapshot+");")


class _Store:
    def __init__(self):
        self.fd = media._open_root_controlled_path(_INPUT)
        try:
            self.ident = backup._id(backup._dir(self.fd,True)); self.mount = backup._mount(self.fd)
            self.lock = os.open('.lock',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK,dir_fd=self.fd)
            self.lock_id = backup._id(backup._file(self.lock,0o600,True)); fcntl.flock(self.lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            self.check()
            if sorted(os.listdir(self.fd)) != ['.lock']: _fail()
        except BaseException:
            if hasattr(self,'lock'): os.close(self.lock)
            os.close(self.fd); raise

    def check(self):
        if (backup._id(backup._dir(self.fd,True)) != self.ident or backup._mount(self.fd) != self.mount
                or backup._id(os.stat(_INPUT,follow_symlinks=False)) != self.ident
                or backup._id(backup._file(self.lock,0o600,True)) != self.lock_id
                or backup._id(os.stat('.lock',dir_fd=self.fd,follow_symlinks=False)) != self.lock_id): _fail()

    def write(self,name,value):
        if name not in ('source-freeze-intent.json','source-freeze-receipt.json'): _fail()
        self.check(); payload=_json(value)
        if len(payload)>16384: _fail()
        fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=self.fd)
        try:
            view=memoryview(payload)
            while view:
                count=os.write(fd,view)
                if count<=0: _fail()
                view=view[count:]
            backup._file(fd,0o600); os.fsync(fd)
        finally: os.close(fd)
        os.fsync(self.fd); self.check()

    def close(self):
        os.close(self.lock); os.close(self.fd)


class SourceFreeze:
    """One process and one PostgreSQL backend own the source lock and dump."""
    def __init__(self):
        self.proc=None; self.store=None; self.ready=False; self.dump_sha=''; self.dump_bytes=0
        peer._host_namespace(); backup._security_visibility()
        self.policy,self.policy_sha=_policy(); self.store=_Store()
        try:
            approved=approval.consume_host_approval('reader-freeze',self.policy['generation'],self.policy_sha,self.policy_sha,self.policy['ownerPublicKeySha256'])
            self.identity=_container(self.policy)
            self.store.write('source-freeze-intent.json',{'format':'reader-source-freeze-intent/1','generation':self.policy['generation'],
                'policySha256':self.policy_sha,'sourceContainerId':self.policy['sourceContainerId'],
                'reviewNonce':approved['nonce'],'reviewSha256':approved['reviewSha256'],'holderPid':os.getpid(),'holderStartTicks':str(peer._start_ticks(os.getpid()))})
            self.proc=subprocess.Popen(_docker_exec(self.policy,['/usr/local/bin/psql','-X','-q','-t','-A','-v','ON_ERROR_STOP=1',
                 '-h','/var/run/postgresql','-U','reader','-d','reader']),stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,env=_env(),bufsize=0)
            self.pg_process_start=str(peer._start_ticks(self.proc.pid))
            locks=','.join('public."%s"' % name for name in _TABLES)
            self.initial=self._execute("BEGIN ISOLATION LEVEL REPEATABLE READ; SET LOCAL lock_timeout='120s'; SET LOCAL idle_in_transaction_session_timeout=0; SET LOCAL TIME ZONE 'UTC'; LOCK TABLE "+locks+' IN SHARE MODE; '+_query(True),timeout=130)
            self._validate(self.initial,True)
            self.snapshot_id=self.initial['snapshotId']; self.backend_pid=self.initial['backendPid']; self.backend_start=self.initial['backendStart']
            self.backend_start_micros=self.initial['backendStartEpochMicros']; self.started_at=_now()
            self._dump()
            self.ready=True; self._check()
        except BaseException:
            self.close(); raise ReaderFreezeError('Reviewed Reader source snapshot unavailable or lock lost.') from None

    def _execute(self,sql,timeout=10):
        if self.proc is None or self.proc.poll() is not None or str(peer._start_ticks(self.proc.pid)) != self.pg_process_start: _fail()
        marker='reader_snapshot_'+os.urandom(16).hex(); command=(sql+'\n\\echo '+marker+'\n').encode('ascii')
        self.proc.stdin.write(command); self.proc.stdin.flush(); deadline=time.monotonic()+timeout; data=bytearray()
        while True:
            remain=deadline-time.monotonic()
            if remain<=0 or self.proc.poll() is not None: _fail()
            if not select.select([self.proc.stdout],[],[],remain)[0]: _fail()
            part=os.read(self.proc.stdout.fileno(),1)
            if not part or len(data)>=65536: _fail()
            data.extend(part)
            if data.endswith((marker+'\n').encode('ascii')): break
        lines=data.decode('utf8').splitlines()
        if len(lines)!=2 or lines[1]!=marker: _fail()
        return json.loads(lines[0],object_pairs_hook=writer._unique)

    def _validate(self,facts,first=False):
        keys={'backendPid','backendStart','backendStartEpochMicros','databaseOid','systemIdentifier','databaseName','userName','inRecovery','serverVersion','unsupportedRoles','readerRoleProblem','readerMemberships','databaseAclProblem','roleSettings','tables','sequenceNames','otherRelations','unsupportedRelations','largeObjects','shareLocks','sequences'}
        if first: keys.add('snapshotId')
        if (type(facts) is not dict or set(facts)!=keys or type(facts['backendPid']) is not int or facts['backendPid']<1
                or type(facts['backendStart']) is not str or not facts['backendStart'] or type(facts['backendStartEpochMicros']) is not str or not _DIGITS.fullmatch(facts['backendStartEpochMicros']) or facts['databaseOid']!=self.policy['databaseOid']
                or facts['systemIdentifier']!=self.policy['systemIdentifier'] or facts['databaseName']!='reader' or facts['userName']!='reader'
                or type(facts['serverVersion']) is not int or not 160000<=facts['serverVersion']<170000
                or facts['unsupportedRoles']!=0 or facts['readerRoleProblem'] is not False or facts['readerMemberships']!=0
                or facts['databaseAclProblem'] is not False or facts['roleSettings']!=0
                or facts['inRecovery'] is not False or facts['tables']!=sorted(_TABLES) or facts['sequenceNames']!=sorted(_SEQUENCES)
                or facts['otherRelations']!=0 or facts['unsupportedRelations']!=0 or facts['largeObjects']!=0
                or facts['shareLocks']!=len(_TABLES) or type(facts['sequences']) is not dict or set(facts['sequences'])!=set(_SEQUENCES)
                or any(type(v) is not str or not re.fullmatch(r'[0-9]+:(true|false)',v) for v in facts['sequences'].values())
                or first and (type(facts['snapshotId']) is not str or not _SNAPSHOT.fullmatch(facts['snapshotId']))): _fail()

    def _check(self):
        if _policy() != (self.policy,self.policy_sha) or _container(self.policy) != self.identity: _fail()
        self.store.check(); facts=self._execute(_query(False)); self._validate(facts)
        if (facts['backendPid']!=self.backend_pid or facts['backendStart']!=self.backend_start
                or facts['backendStartEpochMicros']!=self.backend_start_micros or facts['sequences']!=self.initial['sequences']): _fail()
        if hasattr(self,'dump_identity'):
            fd=os.open('reader.dump',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=self.store.fd)
            try:
                st=backup._file(fd,0o600,limit=_MAX_DUMP)
                if backup._content_id(st)!=self.dump_identity or backup._content_id(os.stat('reader.dump',dir_fd=self.store.fd,follow_symlinks=False))!=self.dump_identity: _fail()
            finally: os.close(fd)
        return facts

    def _dump(self):
        self._check(); name='.reader-dump-'+os.urandom(16).hex()+'.partial'
        fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=self.store.fd)
        try:
            child=subprocess.Popen(_docker_exec(self.policy,['/usr/local/bin/pg_dump','-h','/var/run/postgresql','-U','reader',
                    '-d','reader','-Fc','--snapshot='+self.snapshot_id]),stdin=subprocess.DEVNULL,stdout=fd,stderr=subprocess.DEVNULL,env=_env())
            try:
                deadline=time.monotonic()+900
                while child.poll() is None:
                    if time.monotonic()>=deadline: _fail()
                    self._check(); time.sleep(1)
                if child.returncode!=0: _fail()
            except BaseException:
                if child.poll() is None: child.kill(); child.wait(timeout=10)
                raise
            os.fsync(fd); meta=os.fstat(fd)
            if not stat.S_ISREG(meta.st_mode) or meta.st_uid!=0 or meta.st_gid!=0 or stat.S_IMODE(meta.st_mode)!=0o600 or meta.st_nlink!=1 or not 5<=meta.st_size<=_MAX_DUMP: _fail()
        finally: os.close(fd)
        self._check(); reader=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=self.store.fd)
        try:
            before=backup._file(reader,0o600,limit=_MAX_DUMP); h=hashlib.sha256(); total=0
            while True:
                data=os.read(reader,1024*1024)
                if not data: break
                h.update(data); total+=len(data)
                if total>_MAX_DUMP: _fail()
            if total!=before.st_size or backup._content_id(os.fstat(reader))!=backup._content_id(before): _fail()
            os.lseek(reader,0,os.SEEK_SET)
            if os.read(reader,5)!=b'PGDMP': _fail()
            self.dump_sha=h.hexdigest(); self.dump_bytes=total
        finally: os.close(reader)
        self._check(); os.link(name,'reader.dump',src_dir_fd=self.store.fd,dst_dir_fd=self.store.fd,follow_symlinks=False)
        os.fsync(self.store.fd); os.unlink(name,dir_fd=self.store.fd); os.fsync(self.store.fd)
        fd=os.open('reader.dump',os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=self.store.fd)
        try:
            finished=backup._file(fd,0o600,limit=_MAX_DUMP)
            if finished.st_size!=self.dump_bytes or backup._content_id(finished)!=backup._content_id(os.stat('reader.dump',dir_fd=self.store.fd,follow_symlinks=False)): _fail()
            self.dump_identity=backup._content_id(finished)
        finally: os.close(fd)
        self._check(); self.store.write('source-freeze-receipt.json',{'format':'reader-source-freeze-receipt/1','generation':self.policy['generation'],
            'policySha256':self.policy_sha,'sourceContainerId':self.policy['sourceContainerId'],'databaseOid':self.policy['databaseOid'],
            'systemIdentifier':self.policy['systemIdentifier'],'snapshotId':self.snapshot_id,'freezeStartedAt':self.started_at,
            'sourceDumpSha256':self.dump_sha,'sourceDumpBytes':self.dump_bytes,'backendPid':self.backend_pid,'backendStart':self.backend_start,
            'backendStartEpochMicros':self.backend_start_micros,'lockSetSha256':_LOCK_SHA,'windowGeneration':self.policy['windowGeneration']})

    def status(self):
        if not self.ready: _fail()
        self._check()
        return {'format':'reader-source-writes-frozen/1','generation':self.policy['generation'],
                'sourceContainerId':self.policy['sourceContainerId'],'databaseOid':self.policy['databaseOid'],
                'systemIdentifier':self.policy['systemIdentifier'],'snapshotId':self.snapshot_id,'freezeStartedAt':self.started_at,
                'observedAt':_now(),'windowGeneration':self.policy['windowGeneration'],'sourceLockSetSha256':_LOCK_SHA,
                'sourceDumpSha256':self.dump_sha,'sourceDumpBytes':self.dump_bytes,'liveBackendPid':self.backend_pid,
                'liveBackendStart':self.backend_start,'liveBackendStartEpochMicros':self.backend_start_micros,'holderPid':os.getpid(),'holderStartTicks':str(peer._start_ticks(os.getpid())),
                'lockHeld':True,'sourceWritesFrozen':True}

    def close(self):
        self.ready=False
        if self.proc is not None:
            if self.proc.poll() is None:
                try: self.proc.stdin.write(b'ROLLBACK;\n\\q\n'); self.proc.stdin.flush(); self.proc.wait(timeout=5)
                except Exception:
                    try: self.proc.kill(); self.proc.wait(timeout=5)
                    except Exception: pass
            self.proc=None
        if self.store is not None: self.store.close(); self.store=None


def _socket_parent():
    fd=media._open_root_controlled_path(_SOCKET_DIR)
    try:
        parent=os.fstat(fd)
        if parent.st_uid!=0 or parent.st_gid!=0 or stat.S_IMODE(parent.st_mode)!=0o700 or not backup._known_xattrs(fd): _fail()
        return (parent.st_dev,parent.st_ino)
    finally: os.close(fd)


def _line(sock,maximum=16384):
    data=bytearray()
    while len(data)<=maximum:
        part=sock.recv(1)
        if not part: _fail()
        if part==b'\n': return bytes(data)
        data.extend(part)
    _fail()


def require_reader_source_frozen():
    """Query the root-only live holder; never accepts caller assertions."""
    identity=_socket_parent(); st=os.lstat(_SOCKET)
    if not stat.S_ISSOCK(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or stat.S_IMODE(st.st_mode)!=0o600: _fail()
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as client:
        client.settimeout(15); client.connect(_SOCKET)
        pid,uid,_gid=struct.unpack('3i',client.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
        if uid!=0 or pid<=1: _fail()
        start=str(peer._start_ticks(pid)); client.sendall(b'status\n')
        value=json.loads(_line(client).decode('ascii'),object_pairs_hook=writer._unique)
        keys={'format','generation','sourceContainerId','databaseOid','systemIdentifier','snapshotId','freezeStartedAt','observedAt',
              'windowGeneration','sourceLockSetSha256','sourceDumpSha256','sourceDumpBytes','liveBackendPid','liveBackendStart',
              'liveBackendStartEpochMicros','holderPid','holderStartTicks','lockHeld','sourceWritesFrozen'}
        current_socket=os.lstat(_SOCKET)
        if (type(value) is not dict or set(value)!=keys or value.get('format')!='reader-source-writes-frozen/1' or value.get('holderPid')!=pid
                or value.get('holderStartTicks')!=start or value.get('lockHeld') is not True or value.get('sourceWritesFrozen') is not True
                or not _HASH.fullmatch(str(value.get('generation',''))) or not _HASH.fullmatch(str(value.get('sourceContainerId','')))
                or not _UUID.fullmatch(str(value.get('windowGeneration',''))) or value.get('sourceLockSetSha256')!=_LOCK_SHA
                or not _DIGITS.fullmatch(str(value.get('databaseOid',''))) or not _DIGITS.fullmatch(str(value.get('systemIdentifier','')))
                or not _DIGITS.fullmatch(str(value.get('liveBackendStartEpochMicros',''))) or type(value.get('liveBackendPid')) is not int or value['liveBackendPid']<1
                or type(value.get('liveBackendStart')) is not str or not value['liveBackendStart'] or not _SNAPSHOT.fullmatch(str(value.get('snapshotId','')))
                or any(type(value.get(name)) is not str or not re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z',value[name]) for name in ('freezeStartedAt','observedAt'))
                or not _HASH.fullmatch(str(value.get('sourceDumpSha256',''))) or type(value.get('sourceDumpBytes')) is not int or value['sourceDumpBytes']<5
                or str(peer._start_ticks(pid))!=start or _socket_parent()!=identity
                or (st.st_dev,st.st_ino)!=(current_socket.st_dev,current_socket.st_ino)): _fail()
        return value


def serve_reader_source_freeze():
    """Hold the source transaction until process termination or detected error."""
    peer._host_namespace(); backup._security_visibility(); parent=_socket_parent()
    try: os.lstat(_SOCKET)
    except FileNotFoundError: pass
    else: _fail()
    holder=SourceFreeze(); server=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM); socket_id=None; stopped=False
    def stop(_signal,_frame):
        nonlocal stopped
        stopped=True
    previous={kind:signal.signal(kind,stop) for kind in (signal.SIGINT,signal.SIGTERM)}
    try:
        server.bind(_SOCKET); os.chmod(_SOCKET,0o600); st=os.lstat(_SOCKET)
        if not stat.S_ISSOCK(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or stat.S_IMODE(st.st_mode)!=0o600: _fail()
        socket_id=(st.st_dev,st.st_ino); server.listen(8); server.settimeout(1)
        while not stopped:
            holder._check()
            if _socket_parent()!=parent or (os.lstat(_SOCKET).st_dev,os.lstat(_SOCKET).st_ino)!=socket_id: _fail()
            try: client,_=server.accept()
            except socket.timeout: continue
            with client:
                client.settimeout(10); _pid,uid,_gid=struct.unpack('3i',client.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
                if uid!=0 or _line(client,32)!=b'status': _fail()
                client.sendall(_json(holder.status()))
    finally:
        server.close(); holder.close()
        # Never unlink an unreviewed socket: the original identity must still match.
        if socket_id is not None:
            try:
                st=os.lstat(_SOCKET)
                if (st.st_dev,st.st_ino)==socket_id and stat.S_ISSOCK(st.st_mode): os.unlink(_SOCKET)
            except OSError: pass
        for kind,old in previous.items(): signal.signal(kind,old)
