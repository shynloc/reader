#!/usr/bin/env python3
"""Switch a verified offline clone to Reader's existing HTTPS entry point.

The source holder must remain alive.  This tool never releases it, starts old
writers, runs a migration, or rolls traffic back after a reload was attempted.
All state is bound to an operator-provided root-only config and actual Docker,
PostgreSQL, media and HTTP observations.  Interrupted states require review.
"""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time
import urllib.request

DOCKER = '/usr/bin/docker'
ENV = {'PATH': '/usr/bin:/bin', 'LANG': 'C', 'LC_ALL': 'C', 'DOCKER_CONFIG': '/dev/null'}
TABLES = ('topics', 'digests', 'digest_items', 'generation_runs', 'page_views', 'page_dwells')
SEQUENCES = tuple(name + '_id_seq' for name in TABLES)
HASH = re.compile(r'[a-f0-9]{64}')
ID = re.compile(r'[a-f0-9]{64}')
NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}')


def fail(code):
    raise RuntimeError(code)


def require(value, code):
    if not value:
        fail(code)


def unique(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, 'duplicate_json_key')
        result[key] = value
    return result


def run(args, limit=1024 * 1024, timeout=30):
    result = subprocess.run(args, env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    require(result.returncode == 0 and len(result.stdout) <= limit, 'command_failed')
    return result.stdout


def docker(*args):
    return run([DOCKER, '--host', 'unix:///var/run/docker.sock', '--config', '/dev/null', *args])


def regular(path, limit=1048576, owner=0, group=0, mode=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        before = os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and before.st_uid == owner and before.st_gid == group and before.st_nlink == 1 and not before.st_mode & 0o022 and (mode is None or stat.S_IMODE(before.st_mode) == mode) and before.st_size <= limit, 'unsafe_file')
        data = bytearray()
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            data.extend(chunk)
            require(len(data) <= limit, 'file_too_large')
        after = os.fstat(fd)
        current = os.stat(path, follow_symlinks=False)
        require(all(getattr(before, key) == getattr(after, key) == getattr(current, key) for key in ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns')), 'file_changed')
        return bytes(data), before
    finally:
        os.close(fd)


def inspect(ident):
    require(ID.fullmatch(ident) is not None, 'invalid_container_id')
    fmt = '{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State}}\t{{json .HostConfig.RestartPolicy.Name}}\t{{json .HostConfig.PortBindings}}\t{{json .Mounts}}\t{{json .NetworkSettings.Networks}}'
    fields = docker('inspect', '--format', fmt, ident).decode('utf-8').strip().split('\t')
    require(len(fields) == 8, 'container_inspection_failed')
    keys = ('id', 'name', 'image', 'state', 'restart', 'ports', 'mounts', 'networks')
    result = dict(zip(keys, (json.loads(field, object_pairs_hook=unique) for field in fields)))
    require(result['id'] == ident, 'container_identity_changed')
    return result


def psql(container, sql):
    output = docker('exec', '--user', '70:70', container, '/usr/local/bin/psql', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-h', '/var/run/postgresql', '-U', 'reader', '-d', 'reader', '-c', sql)
    lines = [line for line in output.decode('utf-8').splitlines() if line.strip()]
    require(len(lines) == 1, 'database_observation_failed')
    return json.loads(lines[0], object_pairs_hook=unique)


def source_observation(receipt):
    tables = ','.join("'%s'" % name for name in TABLES)
    seq = ','.join("'%s',(SELECT last_value::text||':'||is_called::text FROM public.\"%s\")" % (name, name) for name in SEQUENCES)
    pid = receipt['backendPid']
    sql = ("SELECT json_build_object('backendPid',a.pid,'backendStartEpochMicros',(extract(epoch FROM a.backend_start)*1000000)::numeric(30,0)::text,"
           "'databaseOid',(SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()),"
           "'systemIdentifier',(SELECT system_identifier::text FROM pg_catalog.pg_control_system()),"
           "'locks',(SELECT count(DISTINCT c.relname) FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_class c ON c.oid=l.relation JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE l.pid=a.pid AND l.mode='ShareLock' AND l.granted AND n.nspname='public' AND c.relname IN (" + tables + ")),"
           "'sequences',json_build_object(" + seq + ")) FROM pg_catalog.pg_stat_activity a WHERE a.pid=" + str(pid) + ';')
    actual = psql(receipt['sourceContainerId'], sql)
    require(actual.get('locks') == 6 and all(actual.get(key) == receipt.get(key) for key in ('backendPid', 'backendStartEpochMicros', 'databaseOid', 'systemIdentifier', 'sequences')), 'source_lock_lost_or_changed')


def owner_observation(config):
    owner = config['ownerId']
    claim = config['ownerClaimSha256']
    sql = ("SELECT json_build_object('systemIdentifier',(SELECT system_identifier::text FROM pg_control_system()),"
           "'databaseOid',(SELECT oid::text FROM pg_database WHERE datname=current_database()),"
           "'users',(SELECT count(*) FROM wb_users),"
           "'claimMatches',(SELECT count(*) FROM wb_users WHERE id='" + owner + "' AND password_hash='reader-owner-claim-v1:" + claim + "'),"
           "'sessions',(SELECT count(*) FROM wb_sessions));")
    actual = psql(config['targetContainerId'], sql)
    require(actual == {'systemIdentifier': config['targetSystemIdentifier'], 'databaseOid': config['targetDatabaseOid'], 'users': 1, 'claimMatches': 1, 'sessions': 0}, 'target_claim_or_database_mismatch')


def media_observation(config, receipt):
    target = '/var/lib/docker/volumes/' + config['targetMediaVolume'] + '/_data'
    mounted = json.loads(docker('volume', 'inspect', '--format', '{{json .Mountpoint}}', config['targetMediaVolume']).decode('ascii'))
    require(mounted == target and os.path.realpath(target) == target, 'target_media_changed')
    directory = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        initial = os.fstat(directory)
        require(initial.st_uid == 100 and initial.st_gid == 101 and stat.S_IMODE(initial.st_mode) == 0o700, 'unsafe_media')
        names = sorted(os.listdir(directory))
        require(len(names) <= 100000, 'media_limit')
        files, total = [], 0
        for name in names:
            require(re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(?:png|jpg|webp|gif)', name) is not None, 'unexpected_media_name')
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory)
            try:
                before = os.fstat(fd)
                require(stat.S_ISREG(before.st_mode) and before.st_uid == 100 and before.st_gid == 101 and stat.S_IMODE(before.st_mode) == 0o600 and before.st_nlink == 1 and before.st_dev == initial.st_dev, 'unsafe_media_file')
                digest, size = hashlib.sha256(), 0
                while True:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    digest.update(chunk)
                    size += len(chunk)
                after = os.fstat(fd)
                require(all(getattr(before, key) == getattr(after, key) for key in ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns')) and size == before.st_size, 'media_changed')
                files.append({'storageKey': name, 'size': size, 'sha256': digest.hexdigest()})
                total += size
            finally:
                os.close(fd)
        after_dir = os.fstat(directory)
        require((initial.st_dev, initial.st_ino, initial.st_mtime_ns, initial.st_ctime_ns) == (after_dir.st_dev, after_dir.st_ino, after_dir.st_mtime_ns, after_dir.st_ctime_ns) and sorted(os.listdir(directory)) == names, 'media_changed')
    finally:
        os.close(directory)
    canonical = json.dumps({'format': 'reader-media-inventory/1', 'files': files}, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    expected = receipt.get('media')
    require(type(expected) is dict and expected.get('files') == len(files) and expected.get('bytes') == total and expected.get('inventorySha256') == hashlib.sha256(canonical).hexdigest(), 'media_inventory_mismatch')


def http_status(url):
    request = urllib.request.Request(url, headers={'Accept': 'application/json'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=10) as response:
        require(response.status == 200, 'web_not_ready')
        body = response.read(65537)
        require(len(body) <= 65536, 'web_response_too_large')
        return json.loads(body.decode('utf-8'), object_pairs_hook=unique)


def write_new(directory, name, value):
    data = (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
    try:
        view = memoryview(data)
        while view:
            count = os.write(fd, view)
            require(count > 0, 'journal_write_failed')
            view = view[count:]
        os.fsync(fd)
    finally:
        os.close(fd)
    os.fsync(directory)


def main():
    require(os.geteuid() == 0 and len(sys.argv) == 2 and re.fullmatch(r'/root/reader-workbench-offline-[a-f0-9]{32}/cutover-config\.json', sys.argv[1]) is not None, 'invalid_arguments')
    config_path = sys.argv[1]
    stage = os.path.dirname(config_path)
    stage_info = os.lstat(stage)
    require(stat.S_ISDIR(stage_info.st_mode) and stage_info.st_uid == 0 and stage_info.st_gid == 0 and stat.S_IMODE(stage_info.st_mode) == 0o700, 'unsafe_stage')
    raw, _ = regular(config_path, 16384, mode=0o600)
    config = json.loads(raw, object_pairs_hook=unique)
    keys = {'format', 'sourceContainerId', 'oldWebContainerId', 'targetContainerId', 'targetImageId', 'appContainerId', 'appImageId', 'targetPGVolume', 'targetMediaVolume', 'targetNetworkId', 'targetSystemIdentifier', 'targetDatabaseOid', 'restoreReceiptSha256', 'ownerId', 'ownerClaimSha256', 'nginxOriginalSha256'}
    require(type(config) is dict and set(config) == keys and config['format'] == 'reader-offline-traffic-cutover/1', 'invalid_config')
    require(all(type(config.get(key)) is str and ID.fullmatch(config[key]) for key in ('sourceContainerId', 'oldWebContainerId', 'targetContainerId', 'appContainerId', 'targetNetworkId')), 'invalid_config')
    require(all(type(config.get(key)) is str and re.fullmatch(r'sha256:[a-f0-9]{64}', config[key]) for key in ('targetImageId', 'appImageId')), 'invalid_config')
    require(all(type(config.get(key)) is str and NAME.fullmatch(config[key]) for key in ('targetPGVolume', 'targetMediaVolume', 'ownerId')), 'invalid_config')
    require(all(type(config.get(key)) is str and HASH.fullmatch(config[key]) for key in ('restoreReceiptSha256', 'ownerClaimSha256', 'nginxOriginalSha256')), 'invalid_config')
    require(all(type(config.get(key)) is str and re.fullmatch(r'[1-9][0-9]{0,19}', config[key]) for key in ('targetSystemIdentifier', 'targetDatabaseOid')), 'invalid_config')
    suffix = os.path.basename(stage).removeprefix('reader-workbench-offline-')
    require(config['targetPGVolume'] == 'reader-offline-pg-' + suffix and config['targetMediaVolume'] == 'reader-offline-media-' + suffix and len({config['sourceContainerId'], config['oldWebContainerId'], config['targetContainerId'], config['appContainerId']}) == 4, 'source_target_not_isolated')
    ready_raw, _ = regular(os.path.join(stage, 'ready.json'), 65536, mode=0o600)
    ready = json.loads(ready_raw, object_pairs_hook=unique)
    require(ready.get('format') == 'reader-offline-source-ready/1' and ready.get('sourceContainerId') == config['sourceContainerId'] and type(ready.get('backendPid')) is int and ready['backendPid'] > 1 and type(ready.get('holderPid')) is int and ready['holderPid'] > 1 and type(ready.get('holderStartTicks')) is str and ready['holderStartTicks'].isdigit() and ready.get('systemIdentifier') != config['targetSystemIdentifier'], 'source_ready_invalid')
    with open('/proc/%d/stat' % ready['holderPid'], 'rt', encoding='ascii') as stream:
        fields = stream.read(65537).rsplit(')', 1)[1].strip().split()
    require(len(fields) > 19 and fields[19] == ready['holderStartTicks'], 'source_holder_changed')
    with open('/proc/%d/cmdline' % ready['holderPid'], 'rb') as stream:
        command = stream.read(65537).split(b'\0')
    expected_script = ('/root/reader-workbench-offline-code-' + os.path.basename(stage).removeprefix('reader-workbench-offline-') + '/offline-reader-freeze.py').encode('ascii')
    require(expected_script in command and os.path.join(stage, 'config.json').encode('ascii') in command, 'source_holder_changed')
    receipt_raw, _ = regular(os.path.join(stage, 'restore-receipt.json'), 65536, mode=0o600)
    require(hashlib.sha256(receipt_raw).hexdigest() == config['restoreReceiptSha256'], 'restore_receipt_changed')
    receipt = json.loads(receipt_raw, object_pairs_hook=unique)
    require(receipt.get('ok') is True and receipt.get('action') == 'restore' and type(receipt.get('databaseSha256')) is str and HASH.fullmatch(receipt['databaseSha256']) and type(receipt.get('protectedPublicSha256')) is str and HASH.fullmatch(receipt['protectedPublicSha256']), 'restore_not_completed')
    old = inspect(config['oldWebContainerId'])
    source = inspect(config['sourceContainerId'])
    target = inspect(config['targetContainerId'])
    app = inspect(config['appContainerId'])
    require(old['name'] == '/reader-web-1' and old['state'].get('Running') is False and old['restart'] == 'no' and source['name'] == '/reader-postgres-1' and source['state'].get('Running') is True and source['image'] == ready.get('sourceImageId'), 'old_writer_not_stopped')
    source_mounts = [item for item in source['mounts'] if item.get('Destination') == '/var/lib/postgresql/data']
    require(len(source_mounts) == 1 and source_mounts[0].get('Type') == 'volume' and source_mounts[0].get('Name') == 'reader_reader_pg' and ready.get('sourceVolumeName') == 'reader_reader_pg', 'source_volume_changed')
    require(target['state'].get('Running') is True and target['image'] == config['targetImageId'] and app['state'].get('Running') is True and app['image'] == config['appImageId'], 'new_service_not_running')
    require(target['ports'] in (None, {}) and app['ports'] == {'3000/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '5589'}]}, 'unsafe_port_binding')
    for observed, destination, volume in ((target, '/var/lib/postgresql/data', config['targetPGVolume']), (app, '/app/var/media', config['targetMediaVolume'])):
        mounts = [item for item in observed['mounts'] if item.get('Destination') == destination]
        require(len(mounts) == 1 and mounts[0].get('Type') == 'volume' and mounts[0].get('Name') == volume and mounts[0].get('RW') is True, 'target_volume_changed')
        require(any(item.get('NetworkID') == config['targetNetworkId'] for item in observed['networks'].values()), 'target_network_changed')
    source_observation(ready)
    owner_observation(config)
    media_observation(config, receipt)
    require(docker('exec', '--user', '100:101', config['appContainerId'], 'printenv', 'WB_WORKER_DISABLED').strip() == b'1', 'worker_not_disabled')
    http_status('http://127.0.0.1:5589/api/health')
    auth = http_status('http://127.0.0.1:5589/api/workbench/auth/status')
    require(auth.get('claimRequired') is True and auth.get('authenticated') is False, 'registration_not_ready')
    nginx_path = '/etc/nginx/conf.d/reader.example.com.conf'
    old_bytes, old_info = regular(nginx_path)
    require(hashlib.sha256(old_bytes).hexdigest() == config['nginxOriginalSha256'], 'nginx_config_changed')
    previous = b'proxy_pass http://127.0.0.1:5588;'
    replacement = b'proxy_pass http://127.0.0.1:5589;'
    require(old_bytes.count(previous) == 1 and old_bytes.count(replacement) == 0, 'nginx_upstream_ambiguous')
    candidate = old_bytes.replace(previous, replacement)
    journal_path = os.path.join(stage, 'cutover')
    os.mkdir(journal_path, 0o700)
    journal = os.open(journal_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    parent = os.open('/etc/nginx/conf.d', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    name = os.path.basename(nginx_path)
    backup = '.reader-offline-original-' + suffix
    temporary = '.reader-offline-new-' + suffix
    replaced = False
    reload_attempted = False
    try:
        write_new(journal, '00-preflight.json', {'format': 'reader-offline-cutover-preflight/1', 'sourceHolderPid': ready['holderPid'], 'sourceBackendPid': ready['backendPid'], 'targetContainerId': config['targetContainerId'], 'appContainerId': config['appContainerId'], 'restoreReceiptSha256': config['restoreReceiptSha256'], 'nginxOriginalSha256': config['nginxOriginalSha256'], 'nginxCandidateSha256': hashlib.sha256(candidate).hexdigest()})
        source_observation(ready)
        current_bytes, current_info = regular(nginx_path)
        require(current_bytes == old_bytes and (current_info.st_dev, current_info.st_ino, current_info.st_mtime_ns, current_info.st_ctime_ns) == (old_info.st_dev, old_info.st_ino, old_info.st_mtime_ns, old_info.st_ctime_ns), 'nginx_config_changed')
        os.link(name, backup, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
        linked = os.stat(backup, dir_fd=parent, follow_symlinks=False)
        require((linked.st_dev, linked.st_ino) == (old_info.st_dev, old_info.st_ino), 'nginx_backup_failed')
        write_new(journal, '01-nginx-intent.json', {'originalInode': str(old_info.st_ino), 'backup': backup})
        old_fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent)
        new_fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, stat.S_IMODE(old_info.st_mode), dir_fd=parent)
        try:
            old_stat = os.fstat(old_fd)
            require((old_stat.st_dev, old_stat.st_ino, old_stat.st_mtime_ns) == (old_info.st_dev, old_info.st_ino, old_info.st_mtime_ns), 'nginx_config_changed')
            actual = bytearray()
            while True:
                chunk = os.read(old_fd, 65536)
                if not chunk:
                    break
                actual.extend(chunk)
                require(len(actual) <= 1048576, 'nginx_config_changed')
            require(bytes(actual) == old_bytes and os.fstat(old_fd).st_mtime_ns == old_info.st_mtime_ns, 'nginx_config_changed')
            os.fchown(new_fd, old_info.st_uid, old_info.st_gid)
            os.fchmod(new_fd, stat.S_IMODE(old_info.st_mode))
            for attr in os.listxattr(old_fd):
                os.setxattr(new_fd, attr, os.getxattr(old_fd, attr))
            view = memoryview(candidate)
            while view:
                count = os.write(new_fd, view)
                require(count > 0, 'nginx_write_failed')
                view = view[count:]
            os.fsync(new_fd)
        finally:
            os.close(old_fd)
            os.close(new_fd)
        current = os.stat(name, dir_fd=parent, follow_symlinks=False)
        require((current.st_dev, current.st_ino, current.st_mtime_ns) == (old_info.st_dev, old_info.st_ino, old_info.st_mtime_ns), 'nginx_config_changed')
        os.replace(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
        replaced = True
        os.fsync(parent)
        write_new(journal, '02-nginx-written.json', {'candidateSha256': hashlib.sha256(candidate).hexdigest()})
        run(['/usr/sbin/nginx', '-t'], timeout=15)
        source_observation(ready)
        write_new(journal, '03-reload-intent.json', {'automaticRollback': False})
        # From this point onward even a failed command could have applied the
        # reload.  Preserve the active target and never automatically revert.
        reload_attempted = True
        run(['/usr/sbin/nginx', '-s', 'reload'], timeout=15)
        confirmed = False
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            try:
                result = run(['/usr/bin/curl', '--silent', '--show-error', '--noproxy', '*', '--max-time', '3', '--resolve', 'reader.example.com:443:127.0.0.1', 'https://reader.example.com/api/workbench/auth/status'], limit=65536, timeout=5)
                auth = json.loads(result, object_pairs_hook=unique)
                if auth.get('claimRequired') is True and auth.get('authenticated') is False:
                    confirmed = True
                    break
            except Exception:
                pass
            time.sleep(1)
        require(confirmed, 'public_route_not_confirmed')
        source_observation(ready)
        write_new(journal, '04-complete.json', {'format': 'reader-offline-traffic-switched/1', 'sourceLockRetained': True, 'targetContainerId': config['targetContainerId'], 'appContainerId': config['appContainerId'], 'backup': backup})
        print(json.dumps({'ok': True, 'trafficSwitched': True, 'sourceLockRetained': True}, separators=(',', ':')))
    except Exception:
        # If no reload was attempted, the running service still uses the old
        # configuration.  Restore its exact original inode, but only while the
        # on-disk candidate and backup still match our own observations.
        if replaced and not reload_attempted:
            current_bytes, _ = regular(nginx_path)
            saved = os.stat(backup, dir_fd=parent, follow_symlinks=False)
            require(current_bytes == candidate and (saved.st_dev, saved.st_ino) == (old_info.st_dev, old_info.st_ino), 'nginx_restore_requires_review')
            os.replace(backup, name, src_dir_fd=parent, dst_dir_fd=parent)
            os.fsync(parent)
            try:
                write_new(journal, '03-pre-reload-restored.json', {'restoredBeforeReload': True})
            except Exception:
                pass
        raise
    finally:
        os.close(parent)
        os.close(journal)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        code = str(exc) if re.fullmatch(r'[a-z_]+', str(exc)) else 'cutover_failed'
        sys.stderr.write(json.dumps({'ok': False, 'code': code, 'preserveState': True}, separators=(',', ':')) + '\n')
        sys.exit(1)
