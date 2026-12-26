#!/usr/bin/python3 -I
"""Owner-reviewed fresh PostgreSQL clone and authenticated dump import.

This never operates on the original Reader volume, never promotes the clone,
and does not grant a production gate. It trusts host root, kernel and Docker.
Policy and approvals are root-provisioned; importing authenticates exact dump
bytes and uses a fresh, isolated internal Docker network. Incomplete operations
leave their durable records and resources for manual reconciliation.
"""
import base64
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import stat
import subprocess
import time

import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_media_quarantine as media
import host_production_runner as runner
import host_quarantine_approval as approval
import host_reader_source_freeze as source_freeze
import host_release_peer as peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_IMAGE = re.compile(r'^sha256:[a-f0-9]{64}$')
_NAME = re.compile(r'^readerwb-(?:pg|pgnet)-[a-f0-9]{32}$')
_JOURNAL = '/var/lib/reader-workbench/fresh-pg'
_DUMP_DIR = '/var/lib/reader-workbench/reader-clone-input'
_PASSWORD = '/run/reader-workbench/production-secrets/database'


class ClonePgError(RuntimeError):
    pass


def _fail():
    raise ClonePgError('Reviewed PostgreSQL clone is unavailable or requires reconciliation.')


def _canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii') + b'\n'


def _policy():
    raw = approval._read_file('fresh-pg.json', 0o600, 8192)
    value = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    fields = {'format', 'generation', 'volumeName', 'containerName', 'networkName', 'networkId',
              'imageId', 'sourceDumpSha256', 'sourceDumpBytes', 'ownerPublicKeySha256', 'runnerPolicySha256'}
    if (type(value) is not dict or set(value) != fields or value['format'] != 'reader-fresh-pg-policy/1'
            or any(type(value[k]) is not str or not _HASH.fullmatch(value[k]) for k in
                   ('generation', 'networkId', 'sourceDumpSha256', 'ownerPublicKeySha256', 'runnerPolicySha256'))
            or type(value['imageId']) is not str or not _IMAGE.fullmatch(value['imageId'])
            or any(type(value[k]) is not str or not _NAME.fullmatch(value[k]) for k in ('volumeName', 'containerName', 'networkName'))
            or not value['volumeName'].startswith('readerwb-pg-') or not value['containerName'].startswith('readerwb-pg-')
            or not value['networkName'].startswith('readerwb-pgnet-') or value['volumeName'] == value['containerName']
            or type(value['sourceDumpBytes']) is not int or not 5 <= value['sourceDumpBytes'] <= 16 * 1024**3):
        _fail()
    # Runner binding contains the newly created PG container ID. Do not require
    # it before creation, or the ID/policy dependencies become circular.
    return value, hashlib.sha256(raw).hexdigest()


def _runner_policy(value):
    config, config_hash, wp, _ = runner._config()
    if (config['format'] != 'reader-production-runner/4' or config['generation'] != value['generation']
            or config_hash != value['runnerPolicySha256'] or config['networkName'] != value['networkName']
            or wp['ownerPublicKeySha256'] != value['ownerPublicKeySha256']):
        _fail()
    return config


class _Journal:
    def __init__(self):
        self.directory = media._open_root_controlled_path(_JOURNAL)
        try:
            self.ident = backup._id(backup._dir(self.directory, True))
            self.mount = backup._mount(self.directory)
            self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self.directory)
            self.lock_id = backup._id(backup._file(self.lock, 0o600, True))
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.check()
        except BaseException:
            if hasattr(self, 'lock'): os.close(self.lock)
            os.close(self.directory)
            raise

    def check(self):
        if (backup._id(backup._dir(self.directory, True)) != self.ident or backup._mount(self.directory) != self.mount
                or backup._id(os.stat(_JOURNAL, follow_symlinks=False)) != self.ident
                or backup._id(backup._file(self.lock, 0o600, True)) != self.lock_id
                or backup._id(os.stat('.lock', dir_fd=self.directory, follow_symlinks=False)) != self.lock_id): _fail()

    def write(self, name, value):
        if name not in ('create-intent.json', 'created.json', 'restore-intent.json', 'restored.json'): _fail()
        self.check(); raw = _canonical(value)
        if len(raw) > 8192: _fail()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=self.directory)
        try:
            view = memoryview(raw)
            while view:
                count = os.write(fd, view)
                if count <= 0: _fail()
                view = view[count:]
            backup._file(fd, 0o600); os.fsync(fd)
        finally: os.close(fd)
        os.fsync(self.directory); self.check()

    def read(self, name):
        self.check(); fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self.directory)
        try:
            before = backup._file(fd, 0o600, limit=8192); raw = backup._read(fd, before)
            if (backup._content_id(os.fstat(fd)) != backup._content_id(before)
                    or backup._content_id(os.stat(name, dir_fd=self.directory, follow_symlinks=False)) != backup._content_id(before)): _fail()
            value = json.loads(raw.decode('ascii'), object_pairs_hook=writer._unique)
            if raw != _canonical(value): _fail()
            return value
        finally: os.close(fd)

    def close(self):
        os.close(self.lock); os.close(self.directory)


def _approval(policy, digest, scope, nonce, review_hash):
    key = approval._read_file('owner-key.der', 0o644, 44)
    if len(key) != 44 or not key.startswith(approval._KEY_PREFIX) or hashlib.sha256(key).hexdigest() != policy['ownerPublicKeySha256']: _fail()
    name = {'pg-provision':'fresh-pg-approval.json', 'pg-import':'pg-import-approval.json'}[scope]
    review = json.loads(approval._read_file(name, 0o600, 8192).decode('utf8'), object_pairs_hook=writer._unique)
    keys = {'format','scope','generation','writerPolicySha256','pgPolicySha256','ownerPublicKeySha256','nonce','issuedAtMs','expiresAtMs','signature'}
    if (type(review) is not dict or set(review) != keys or review['format'] != 'reader-host-quarantine-review/1'
            or review['scope'] != scope or review['generation'] != policy['generation']
            or review['writerPolicySha256'] != digest or review['pgPolicySha256'] != digest
            or review['ownerPublicKeySha256'] != policy['ownerPublicKeySha256'] or review['nonce'] != nonce
            or type(review['signature']) is not str or not re.fullmatch(r'[A-Za-z0-9_-]{86}', review['signature'])
            or type(review['issuedAtMs']) is not int or type(review['expiresAtMs']) is not int
            or review['expiresAtMs'] <= review['issuedAtMs'] or review['expiresAtMs'] - review['issuedAtMs'] > approval._MAX_TTL): _fail()
    signature = base64.urlsafe_b64decode(review['signature'] + '==')
    if len(signature) != 64 or base64.urlsafe_b64encode(signature).decode('ascii').rstrip('=') != review['signature']: _fail()
    data = approval._DOMAIN + approval._canonical({k:v for k,v in review.items() if k != 'signature'})
    if hashlib.sha256(data + signature).hexdigest() != review_hash: _fail()
    approval._signature(data, signature, key)
    replay = approval._ReplayStore()
    try:
        records, _, _, _ = replay.read_all(policy['ownerPublicKeySha256'])
        matches = [row for row in records if row['scope'] == scope and row['nonce'] == nonce
                   and row['reviewSha256'] == review_hash and review['issuedAtMs'] <= row['observedAtMs'] < review['expiresAtMs']]
        if len(matches) != 1: _fail()
    finally: replay.close()


def _network(policy, allowed, required=frozenset()):
    raw = docker._exec(['network', 'inspect', '--format', '{{json .}}', policy['networkId']])
    value = json.loads(raw, object_pairs_hook=writer._unique)
    if (type(value) is not dict or value.get('Id') != policy['networkId'] or value.get('Name') != policy['networkName']
            or value.get('Driver') != 'bridge' or value.get('Internal') is not True or type(value.get('Containers')) is not dict
            or not set(value['Containers']).issubset(allowed) or not set(required).issubset(value['Containers'])): _fail()
    # The fixed release client uses hostname "postgres". No other attached
    # container may claim this alias, even if its identity is otherwise allowed.
    for member in set(value['Containers']) - set(required):
        raw = docker._exec(['container','inspect','--format','{{json .NetworkSettings.Networks}}',member])
        networks = json.loads(raw,object_pairs_hook=writer._unique)
        entry = networks.get(policy['networkName']) if type(networks) is dict else None
        aliases = entry.get('Aliases') if type(entry) is dict else None
        if (type(entry) is not dict or entry.get('NetworkID') != policy['networkId']
                or type(aliases) is not list or any(type(alias) is not str for alias in aliases)
                or 'postgres' in aliases): _fail()


def _volume(policy, nonce):
    raw = docker._exec(['volume', 'inspect', '--format', '{{json .}}', policy['volumeName']])
    item = json.loads(raw, object_pairs_hook=writer._unique)
    path = '/var/lib/docker/volumes/' + policy['volumeName'] + '/_data'
    if (type(item) is not dict or item.get('Name') != policy['volumeName'] or item.get('Driver') != 'local'
            or item.get('Scope') != 'local' or item.get('Mountpoint') != path or item.get('Options') not in (None,{})
            or item.get('Labels') != {'reader.fresh-pg':nonce} or os.path.realpath(path) != path): _fail()
    return path


def _volume_mounts(policy, allowed):
    """Reject other Docker containers mounting the clone or an enclosing path.

    This is a point-in-time inventory, not a claim that host namespaces or
    previously opened file descriptors are fenced; the native gate separately
    controls the entire maintenance window.
    """
    target = '/var/lib/docker/volumes/' + policy['volumeName'] + '/_data'
    def sample():
        ids = docker._exec(['container','ls','--all','--quiet','--no-trunc']).splitlines()
        if len(ids) > 10000 or len(set(ids)) != len(ids) or any(not _HASH.fullmatch(item) for item in ids): _fail()
        found = set()
        for ident in sorted(ids):
            raw = docker._exec(['container','inspect','--format','{{json .Mounts}}',ident])
            mounts = json.loads(raw,object_pairs_hook=writer._unique)
            if mounts is None: mounts = []
            if type(mounts) is not list: _fail()
            for item in mounts:
                if type(item) is not dict: _fail()
                kind = item.get('Type')
                if kind == 'volume' and item.get('Name') == policy['volumeName']:
                    found.add(ident)
                elif kind == 'bind':
                    path = item.get('Source')
                    if type(path) is not str or not path.startswith('/'): _fail()
                    path = os.path.realpath(path)
                    if path == target or target.startswith(path.rstrip('/')+'/') or path.startswith(target+'/'):
                        found.add(ident)
        return found
    first = sample(); second = sample()
    if first != second or not first.issubset(allowed): _fail()


def _container(policy, container_id, nonce):
    raw = docker._exec(['container', 'inspect', '--format', '{{json .}}', container_id])
    item = json.loads(raw, object_pairs_hook=writer._unique)
    if (type(item) is not dict or item.get('Id') != container_id or item.get('Name') != '/' + policy['containerName']
            or item.get('Image') != policy['imageId'] or item.get('State',{}).get('Running') is not True
            or item.get('Config',{}).get('Labels') != {'reader.fresh-pg':nonce}
            or item.get('HostConfig',{}).get('Privileged') is not False
            or item.get('HostConfig',{}).get('RestartPolicy',{}).get('Name') != 'no'
            or item.get('HostConfig',{}).get('PortBindings') not in (None,{})
            or type(item.get('Mounts')) is not list): _fail()
    pg_mount = [m for m in item['Mounts'] if m.get('Destination') == '/var/lib/postgresql/data']
    secrets = [m for m in item['Mounts'] if m.get('Destination') == '/run/secrets/clone-password']
    if (len(pg_mount) != 1 or pg_mount[0].get('Type') != 'volume' or pg_mount[0].get('Name') != policy['volumeName']
            or pg_mount[0].get('RW') is not True or len(secrets) != 1 or secrets[0].get('Type') != 'bind'
            or secrets[0].get('Source') != _PASSWORD or secrets[0].get('RW') is not False
            or set(item.get('NetworkSettings',{}).get('Networks',{})) != {policy['networkName']}): _fail()
    network = item['NetworkSettings']['Networks'][policy['networkName']]
    if (type(network) is not dict or network.get('NetworkID') != policy['networkId']
            or type(network.get('Aliases')) is not list or 'postgres' not in network['Aliases']
            or type(network.get('IPAddress')) is not str or not network['IPAddress']): _fail()
    return item


def _query(container_id, sql):
    return docker._exec(['exec', '--user', '70:70', '--env', 'PGHOST=/var/run/postgresql', '--env', 'PGUSER=reader',
                         '--env', 'PGDATABASE=reader', container_id, '/usr/local/bin/psql', '-XAt',
                         '--set', 'ON_ERROR_STOP=1', '--command', sql]).strip()


def _identity(container_id):
    sql = ("SELECT (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()) || ':' || "
           "(pg_catalog.pg_control_system()).system_identifier::text || ':' || "
           "(extract(epoch from pg_catalog.pg_postmaster_start_time())*1000000)::bigint::text || ':' || "
           "pg_catalog.current_setting('server_version_num')")
    parts = _query(container_id, sql).split(':')
    if len(parts) != 4 or not all(re.fullmatch(r'[1-9][0-9]{0,19}', item) for item in parts) or not re.fullmatch(r'16[0-9]{4}', parts[3]): _fail()
    return {'databaseOid':parts[0], 'systemIdentifier':parts[1], 'postmasterStartEpochMicros':parts[2]}


def _reader_relations(container_id):
    sql = ("SELECT count(*) FILTER (WHERE c.relkind IN ('r','p'))::text || ':' || "
           "count(*) FILTER (WHERE c.relkind IN ('r','p') AND c.relname IN "
           "('topics','digests','digest_items','generation_runs','page_views','page_dwells'))::text || ':' || "
           "count(*) FILTER (WHERE c.relkind='S')::text || ':' || "
           "count(*) FILTER (WHERE c.relkind='S' AND c.relname IN "
           "('topics_id_seq','digests_id_seq','digest_items_id_seq','generation_runs_id_seq','page_views_id_seq','page_dwells_id_seq'))::text "
           "FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'")
    if _query(container_id,sql) != '6:6:6:6': _fail()


def _restore_command(container_id):
    if type(container_id) is not str or not _HASH.fullmatch(container_id): _fail()
    return ['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null','exec','--interactive',
            '--user','70:70','--env','PGHOST=/var/run/postgresql','--env','PGUSER=reader','--env','PGDATABASE=reader',
            container_id,'/usr/local/bin/pg_restore','--exit-on-error','--single-transaction','--dbname=reader']


def _password_host(container_id):
    """Use the container's actual non-loopback IPv4 so host HBA applies."""
    if type(container_id) is not str or not _HASH.fullmatch(container_id): _fail()
    def sample():
        raw = docker._exec(['container','inspect','--format','{{json .NetworkSettings.Networks}}',container_id])
        networks = json.loads(raw,object_pairs_hook=writer._unique)
        if type(networks) is not dict or len(networks) != 1: _fail()
        entry = next(iter(networks.values()))
        if type(entry) is not dict or type(entry.get('NetworkID')) is not str or not _HASH.fullmatch(entry['NetworkID']): _fail()
        value = entry.get('IPAddress')
        if type(value) is not str: _fail()
        try: address = ipaddress.IPv4Address(value)
        except ValueError: _fail()
        if str(address) != value or address.is_loopback or address.is_unspecified or address.is_multicast or address.is_link_local: _fail()
        return (entry['NetworkID'],value)
    first = sample()
    if sample() != first: _fail()
    return first[1]


def _password_probe(container_id, password, identity, host):
    """Verify TCP password authentication with positive and negative probes.

    Passwords are sent only on the exec stdin; neither argv nor host environment
    contains them. Output is consumed internally and never forwarded to logs.
    """
    if (type(container_id) is not str or not _HASH.fullmatch(container_id)
            or type(password) is not bytearray or not 1 <= len(password) <= 30000
            or any(byte in password for byte in (0,10,13))
            or type(host) is not str or host != _password_host(container_id)
            or type(identity) is not dict or any(not re.fullmatch(r'[1-9][0-9]{0,19}',str(identity.get(k,'')))
                                                for k in ('systemIdentifier','databaseOid'))): _fail()
    script = ("IFS= read -r PGPASSWORD || exit 81; export PGPASSWORD; "
              "export PGPORT=5432 PGUSER=reader PGDATABASE=reader PGCONNECT_TIMEOUT=5 LANG=C LC_ALL=C; "
              "exec /usr/local/bin/psql -XAt --set ON_ERROR_STOP=1 --command "
              "\"SELECT (pg_catalog.pg_control_system()).system_identifier::text || ':' || "
              "(SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database())\"")
    args = ['/usr/bin/docker','--host','unix:///var/run/docker.sock','--config','/dev/null','exec','--interactive',
            '--user','70:70','--env','PGHOST='+host,container_id,'/bin/sh','-c',script]
    def run(secret):
        docker._socket()
        return subprocess.run(args,input=bytes(secret)+b'\n',stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                              env={'PATH':'/usr/bin:/bin','DOCKER_CONFIG':'/dev/null','LANG':'C','LC_ALL':'C'},
                              timeout=15,check=False)
    expected = (identity['systemIdentifier']+':'+identity['databaseOid']).encode('ascii')
    correct = run(password)
    if correct.returncode != 0 or correct.stdout.strip() != expected or len(correct.stderr)>8192: _fail()
    wrong = bytearray(os.urandom(32).hex().encode('ascii'))
    try:
        if wrong == password: _fail()
        denied = run(wrong)
        if (denied.returncode == 0 or len(denied.stderr)>8192
                or b'password authentication failed for user "reader"' not in denied.stderr): _fail()
        if _password_host(container_id) != host: _fail()
    finally:
        wrong[:] = b'\0' * len(wrong)


def _password_file():
    runner._secret_files()
    before = os.lstat(_PASSWORD)
    fd = os.open(_PASSWORD,os.O_RDONLY|os.O_NOFOLLOW|os.O_CLOEXEC|os.O_NONBLOCK)
    try:
        opened = os.fstat(fd)
        if (writer._identity(before) != writer._identity(opened) or not stat.S_ISREG(opened.st_mode)
                or opened.st_uid != 100 or opened.st_nlink != 1 or stat.S_IMODE(opened.st_mode) != 0o600
                or not 0 < opened.st_size <= 30002 or not backup._known_xattrs(fd)): _fail()
        data = bytearray()
        while len(data) < opened.st_size:
            chunk = os.read(fd,opened.st_size-len(data))
            if not chunk: _fail()
            data.extend(chunk)
        if (os.read(fd,1) or writer._identity(os.fstat(fd)) != writer._identity(opened)
                or writer._identity(os.lstat(_PASSWORD)) != writer._identity(opened)): _fail()
        if data.endswith(b'\n'): data.pop()
        if data.endswith(b'\r'): data.pop()
        try: data.decode('utf-8','strict')
        except UnicodeError: _fail()
        if not data or len(data)>30000 or any(byte in data for byte in (0,10,13)): _fail()
        return data, writer._identity(opened)
    except BaseException:
        if 'data' in locals(): data[:] = b'\0' * len(data)
        raise
    finally: os.close(fd)


def _source_freeze(policy):
    """Read live source authority; caller-supplied or durable status is insufficient."""
    value = source_freeze.require_reader_source_frozen()
    fields = ('generation','windowGeneration','sourceContainerId','databaseOid','systemIdentifier','snapshotId',
              'freezeStartedAt','sourceDumpSha256','sourceDumpBytes','sourceLockSetSha256','liveBackendPid',
              'liveBackendStart','liveBackendStartEpochMicros','holderPid','holderStartTicks')
    if (type(value) is not dict or value.get('format') != 'reader-source-writes-frozen/1'
            or value.get('generation') != policy['generation'] or value.get('sourceDumpSha256') != policy['sourceDumpSha256']
            or value.get('sourceDumpBytes') != policy['sourceDumpBytes']
            or value.get('lockHeld') is not True or value.get('sourceWritesFrozen') is not True
            or any(key not in value for key in fields)): _fail()
    return {key:value[key] for key in fields}


def _source(policy):
    directory = media._open_root_controlled_path(_DUMP_DIR)
    try:
        parent = backup._dir(directory, True)
        fd = os.open('reader.dump', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
        try:
            before = os.fstat(fd)
            if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_gid != 0 or before.st_nlink != 1
                    or stat.S_IMODE(before.st_mode) != 0o600 or before.st_size != policy['sourceDumpBytes']
                    or not backup._known_xattrs(fd)): _fail()
            digest = hashlib.sha256(); first = True; remaining = before.st_size
            while remaining:
                chunk = os.read(fd, min(1048576, remaining))
                if not chunk: _fail()
                if first and not chunk.startswith(b'PGDMP'): _fail()
                first = False; digest.update(chunk); remaining -= len(chunk)
            if (os.read(fd,1) or digest.hexdigest() != policy['sourceDumpSha256']
                    or backup._content_id(os.fstat(fd)) != backup._content_id(before)
                    or backup._content_id(os.stat('reader.dump',dir_fd=directory,follow_symlinks=False)) != backup._content_id(before)
                    or backup._id(backup._dir(directory, True)) != backup._id(parent)): _fail()
            os.lseek(fd,0,os.SEEK_SET)
            return directory, fd, before
        except BaseException:
            os.close(fd); raise
    except BaseException:
        os.close(directory); raise


def create_reviewed_reader_clone():
    """Create a unique private PG volume/container; never adopt or delete an existing one."""
    peer._host_namespace(); backup._security_visibility()
    policy, digest = _policy(); journal = _Journal()
    try:
        if sorted(os.listdir(journal.directory)) != ['.lock']: _fail()
        frozen = _source_freeze(policy); _network(policy, set())
        password, password_identity = _password_file()
        try: _password_probe(frozen['sourceContainerId'],password,frozen,_password_host(frozen['sourceContainerId']))
        finally: password[:] = b'\0' * len(password)
        if _source_freeze(policy) != frozen: _fail()
        result = approval.consume_host_approval('pg-provision',policy['generation'],digest,digest,policy['ownerPublicKeySha256'])
        nonce = os.urandom(32).hex()
        intent = {'format':'reader-fresh-pg-create-intent/1','policySha256':digest,'generation':policy['generation'],
                  'volumeName':policy['volumeName'],'containerName':policy['containerName'],'nonce':nonce,
                  'reviewNonce':result['nonce'],'reviewSha256':result['reviewSha256']}
        journal.write('create-intent.json',intent)
        if policy['volumeName'] in docker._exec(['volume','ls','--quiet']).splitlines(): _fail()
        if policy['containerName'] in docker._exec(['container','ls','--all','--format','{{.Names}}']).splitlines(): _fail()
        if docker._exec(['volume','create','--driver','local','--label','reader.fresh-pg='+nonce,policy['volumeName']]).strip() != policy['volumeName']: _fail()
        path = _volume(policy,nonce); _volume_mounts(policy,set()); vfd = media._open_root_controlled_path(path)
        try:
            st = os.fstat(vfd)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or os.listdir(vfd) or not backup._known_xattrs(vfd): _fail()
            backup._mount(vfd,('ext4','xfs')); volume_device, volume_inode = str(st.st_dev),str(st.st_ino)
        finally: os.close(vfd)
        _network(policy,set())
        args = ['create','--pull=never','--name',policy['containerName'],'--label','reader.fresh-pg='+nonce,
                '--network',policy['networkName'],'--network-alias','postgres','--restart','no','--mount','type=volume,source='+policy['volumeName']+',target=/var/lib/postgresql/data',
                '--mount','type=bind,source='+_PASSWORD+',target=/run/secrets/clone-password,readonly',
                '--env','POSTGRES_USER=reader','--env','POSTGRES_DB=reader','--env','POSTGRES_PASSWORD_FILE=/run/secrets/clone-password',
                '--env','POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=trust',policy['imageId']]
        container_id = docker._exec(args).strip()
        if not _HASH.fullmatch(container_id): _fail()
        if docker._exec(['start',container_id]).strip() != container_id: _fail()
        deadline = time.monotonic()+120
        while True:
            _container(policy,container_id,nonce); _network(policy,{container_id},{container_id}); _volume_mounts(policy,{container_id})
            try: identity = _identity(container_id); break
            except Exception:
                if time.monotonic() >= deadline: _fail()
                time.sleep(1)
        empty = _query(container_id,"SELECT count(*)::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')")
        password, current_password_identity = _password_file()
        try:
            if current_password_identity != password_identity: _fail()
            _password_probe(container_id,password,identity,_password_host(container_id))
        finally: password[:] = b'\0' * len(password)
        if empty != '0' or _policy() != (policy,digest) or _source_freeze(policy) != frozen: _fail()
        journal.write('created.json',{'format':'reader-fresh-pg-created/1','intentSha256':hashlib.sha256(_canonical(intent)).hexdigest(),
                      'containerId':container_id,'volumeDevice':volume_device,'volumeInode':volume_inode,'identity':identity,'initiallyEmpty':True})
        return {'created':True,'generation':policy['generation'],'containerId':container_id,'gateOpened':False}
    finally: journal.close()


def _created(policy, digest, journal):
    intent, created = journal.read('create-intent.json'), journal.read('created.json')
    if (type(intent) is not dict or set(intent) != {'format','policySha256','generation','volumeName','containerName','nonce','reviewNonce','reviewSha256'}
            or intent['format'] != 'reader-fresh-pg-create-intent/1' or intent['policySha256'] != digest
            or intent['generation'] != policy['generation'] or intent['volumeName'] != policy['volumeName']
            or intent['containerName'] != policy['containerName']
            or any(type(intent[k]) is not str or not _HASH.fullmatch(intent[k]) for k in ('nonce','reviewNonce','reviewSha256'))
            or type(created) is not dict or set(created) != {'format','intentSha256','containerId','volumeDevice','volumeInode','identity','initiallyEmpty'}
            or created['format'] != 'reader-fresh-pg-created/1' or created['initiallyEmpty'] is not True
            or created['intentSha256'] != hashlib.sha256(_canonical(intent)).hexdigest()
            or type(created['containerId']) is not str or not _HASH.fullmatch(created['containerId'])
            or any(type(created[k]) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}',created[k]) for k in ('volumeDevice','volumeInode'))): _fail()
    _approval(policy,digest,'pg-provision',intent['reviewNonce'],intent['reviewSha256'])
    path = _volume(policy,intent['nonce']); st = os.stat(path,follow_symlinks=False)
    if str(st.st_dev) != created['volumeDevice'] or str(st.st_ino) != created['volumeInode']: _fail()
    _container(policy,created['containerId'],intent['nonce']); _volume_mounts(policy,{created['containerId']})
    if _identity(created['containerId']) != created['identity']: _fail()
    return intent, created


def import_reviewed_reader_dump():
    """Import exact reviewed custom archive once; unknown outcome is never retried."""
    peer._host_namespace(); backup._security_visibility()
    policy, digest = _policy(); journal = _Journal()
    directory = fd = None
    try:
        if sorted(os.listdir(journal.directory)) != ['.lock','create-intent.json','created.json']: _fail()
        frozen = _source_freeze(policy)
        intent, created = _created(policy,digest,journal); _network(policy,{created['containerId']},{created['containerId']})
        if _query(created['containerId'],"SELECT count(*)::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S','f')") != '0': _fail()
        directory, fd, before = _source(policy)
        consumed = approval.consume_host_approval('pg-import',policy['generation'],digest,digest,policy['ownerPublicKeySha256'])
        pending = {'format':'reader-fresh-pg-restore-intent/1','policySha256':digest,'generation':policy['generation'],
                   'createSha256':hashlib.sha256(_canonical(created)).hexdigest(),'sourceDumpSha256':policy['sourceDumpSha256'],
                   'sourceDumpBytes':policy['sourceDumpBytes'],'reviewNonce':consumed['nonce'],'reviewSha256':consumed['reviewSha256']}
        journal.write('restore-intent.json',pending); _network(policy,{created['containerId']},{created['containerId']}); _created(policy,digest,journal)
        docker._socket()
        command = _restore_command(created['containerId'])
        with os.fdopen(os.dup(fd),'rb',closefd=True) as source:
            result = subprocess.run(command,stdin=source,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                                    env={'PATH':'/usr/bin:/bin','DOCKER_CONFIG':'/dev/null','LANG':'C','LC_ALL':'C'},timeout=1800,check=False)
        if (result.returncode != 0 or backup._content_id(os.fstat(fd)) != backup._content_id(before)
                or backup._content_id(os.stat('reader.dump',dir_fd=directory,follow_symlinks=False)) != backup._content_id(before)): _fail()
        _network(policy,{created['containerId']},{created['containerId']}); _created(policy,digest,journal); _reader_relations(created['containerId'])
        if _policy() != (policy,digest) or _source_freeze(policy) != frozen: _fail()
        journal.write('restored.json',{'format':'reader-fresh-pg-restored/1','intentSha256':hashlib.sha256(_canonical(pending)).hexdigest(),
                      'restoreExitCode':0,'containerId':created['containerId'],'identity':created['identity']})
        return {'restored':True,'generation':policy['generation'],'gateOpened':False}
    finally:
        if fd is not None: os.close(fd)
        if directory is not None: os.close(directory)
        journal.close()


def _inventory_observer(policy, config, pg_id, observer_id):
    """Independently inspect the one temporary, read-only inventory container."""
    if type(observer_id) is not str or not _HASH.fullmatch(observer_id) or observer_id in (pg_id,config['runnerId']): _fail()
    raw = approval._read_file('runner-binding.json',0o600,4096)
    binding = docker._policy(json.loads(raw.decode('utf8'),object_pairs_hook=writer._unique))
    wp,_ = writer._policy()
    if (hashlib.sha256(raw).hexdigest() != wp['runnerPolicySha256'] or binding['runnerId'] != config['runnerId']
            or binding['postgresId'] != pg_id or binding['networkId'] != policy['networkId']
            or binding['networkName'] != config['networkName']): _fail()
    item=json.loads(docker._exec(['container','inspect','--format','{{json .}}',observer_id]),object_pairs_hook=writer._unique)
    cfg=item.get('Config',{}) if type(item) is dict else {}; host=item.get('HostConfig',{}) if type(item) is dict else {}
    labels=cfg.get('Labels') if type(cfg) is dict else None
    nonce=labels.get('reader.clone-inventory') if type(labels) is dict else None
    mounts=item.get('Mounts') if type(item) is dict else None
    net=item.get('NetworkSettings',{}).get('Networks',{}).get(config['networkName'],{}) if type(item) is dict else {}
    running=item.get('State',{}).get('Running') if type(item) is dict else None
    if (type(item) is not dict or item.get('Id') != observer_id or type(nonce) is not str or not re.fullmatch(r'[a-f0-9]{32}',nonce)
            or labels != {'reader.clone-inventory':nonce} or item.get('Name') != '/readerwb-inventory-'+nonce
            or item.get('Image') != config['runnerImage'] or type(running) is not bool
            or cfg.get('User') != '100:101' or cfg.get('Entrypoint') != ['/usr/local/bin/node']
            or cfg.get('Cmd') != ['/app/release/scripts/production-inventory-observer.js']
            or cfg.get('OpenStdin') is not True or cfg.get('Tty') is not False
            or host.get('ReadonlyRootfs') is not True or host.get('Privileged') is not False or host.get('CapDrop') != ['ALL']
            or host.get('CapAdd') not in (None,[]) or host.get('RestartPolicy',{}).get('Name') != 'no'
            or host.get('NetworkMode') != config['networkName'] or host.get('PidMode') not in ('','private')
            or host.get('IpcMode') not in ('','private') or host.get('PortBindings') not in (None,{})
            or host.get('Devices') not in (None,[]) or host.get('DeviceRequests') not in (None,[])
            or type(host.get('SecurityOpt')) is not list or not any(x in ('no-new-privileges','no-new-privileges:true') for x in host['SecurityOpt'])
            or type(mounts) is not list or len(mounts) != 1 or mounts[0].get('Type') != 'bind'
            or mounts[0].get('Source') != _PASSWORD or mounts[0].get('Destination') != '/run/reader-production-secrets/database'
            or mounts[0].get('RW') is not False
            or running and (set(item.get('NetworkSettings',{}).get('Networks',{})) != {config['networkName']}
                            or net.get('NetworkID') != binding['networkId'] or net.get('IPAddress') != binding['runnerIPv4']
                            or type(net.get('Aliases')) is not list or 'postgres' in net['Aliases'])): _fail()
    return running


def require_completed_reader_clone(observer_id=None):
    """Re-observe facts, optionally with a separately revalidated read-only observer."""
    peer._host_namespace(); backup._security_visibility()
    policy, digest = _policy(); config = _runner_policy(policy); journal = _Journal()
    try:
        if sorted(os.listdir(journal.directory)) != ['.lock','create-intent.json','created.json','restore-intent.json','restored.json']: _fail()
        frozen = _source_freeze(policy); _, created = _created(policy,digest,journal)
        pending, restored = journal.read('restore-intent.json'),journal.read('restored.json')
        if (type(pending) is not dict or set(pending) != {'format','policySha256','generation','createSha256','sourceDumpSha256','sourceDumpBytes','reviewNonce','reviewSha256'}
                or pending['format'] != 'reader-fresh-pg-restore-intent/1' or pending['policySha256'] != digest
                or pending['generation'] != policy['generation'] or pending['sourceDumpSha256'] != policy['sourceDumpSha256']
                or pending['sourceDumpBytes'] != policy['sourceDumpBytes'] or pending['createSha256'] != hashlib.sha256(_canonical(created)).hexdigest()
                or any(type(pending[k]) is not str or not _HASH.fullmatch(pending[k]) for k in ('reviewNonce','reviewSha256'))
                or type(restored) is not dict or set(restored) != {'format','intentSha256','restoreExitCode','containerId','identity'}
                or restored['format'] != 'reader-fresh-pg-restored/1' or restored['restoreExitCode'] != 0
                or restored['intentSha256'] != hashlib.sha256(_canonical(pending)).hexdigest()
                or restored['containerId'] != created['containerId'] or restored['identity'] != created['identity']): _fail()
        _approval(policy,digest,'pg-import',pending['reviewNonce'],pending['reviewSha256'])
        if observer_id is None:
            _network(policy,{created['containerId'],config['runnerId']},{created['containerId']})
        else:
            active = _inventory_observer(policy,config,created['containerId'],observer_id)
            if active: _network(policy,{created['containerId'],observer_id},{created['containerId'],observer_id})
            else: _network(policy,{created['containerId']},{created['containerId']})
            if _inventory_observer(policy,config,created['containerId'],observer_id) != active: _fail()
        if _policy() != (policy,digest) or _runner_policy(policy) != config or _source_freeze(policy) != frozen: _fail()
        journal.check(); identity = created['identity']
        return {'format':'reader-completed-reader-clone/1','generation':policy['generation'],
                'runnerPolicySha256':policy['runnerPolicySha256'],'containerId':created['containerId'],
                'volumeName':policy['volumeName'],'volumeDevice':created['volumeDevice'],'volumeInode':created['volumeInode'],
                'sourceDumpSha256':policy['sourceDumpSha256'],'sourceDumpBytes':policy['sourceDumpBytes'],
                **identity,'restoreExitCode':0,'freshTargetVerified':True,'continuousFenceVerified':False}
    finally: journal.close()


if __name__ == '__main__':
    import sys
    try:
        if sys.argv[1:] == ['--create-reviewed']: result = create_reviewed_reader_clone()
        elif sys.argv[1:] == ['--import-reviewed']: result = import_reviewed_reader_dump()
        else: sys.stderr.write('Use --create-reviewed or --import-reviewed after separate Owner approvals.\n'); sys.exit(2)
        print(json.dumps(result,sort_keys=True))
    except Exception:
        sys.stderr.write('Reader clone refused; preserve existing resources and records for review.\n'); sys.exit(1)
