#!/usr/bin/env python3
"""Hold a consistent, read-only Reader snapshot for an isolated migration.

This process never starts or stops a service and never changes the source data.
Run it under a supervised process; retain it until cutover has been confirmed.
The unique root-only output directory and the source container must be prepared
by the operator.  A failed or interrupted export is retained for inspection.
"""
import hashlib
import json
import os
import re
import select
import signal
import stat
import subprocess
import sys
import time

TABLES = ('topics', 'digests', 'digest_items', 'generation_runs', 'page_views', 'page_dwells')
SEQUENCES = tuple(name + '_id_seq' for name in TABLES)
DOCKER = '/usr/bin/docker'
ENV = {'PATH': '/usr/bin:/bin', 'LANG': 'C', 'LC_ALL': 'C', 'DOCKER_CONFIG': '/dev/null'}
stop = False


def fail(code):
    raise RuntimeError(code)


def require(value, code):
    if not value:
        fail(code)


def unique(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, 'duplicate_config_key')
        result[key] = value
    return result


def read_config(path):
    require(re.fullmatch(r'/root/reader-workbench-offline-[a-f0-9]{32}/config\.json', path) is not None, 'invalid_config_path')
    parent = os.path.dirname(path)
    info = os.lstat(parent)
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and info.st_gid == 0 and stat.S_IMODE(info.st_mode) == 0o700, 'unsafe_output_directory')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_gid == 0 and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size <= 4096, 'unsafe_config')
        data = os.read(fd, 4097)
    finally:
        os.close(fd)
    value = json.loads(data.decode('utf-8'), object_pairs_hook=unique)
    keys = {'format', 'sourceContainerId', 'sourceImageId', 'sourceVolumeName'}
    require(type(value) is dict and set(value) == keys and value['format'] == 'reader-offline-source-freeze/1', 'invalid_config')
    require(re.fullmatch(r'[a-f0-9]{64}', value['sourceContainerId']) is not None and re.fullmatch(r'sha256:[a-f0-9]{64}', value['sourceImageId']) is not None and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', value['sourceVolumeName']) is not None, 'invalid_source_identity')
    names = set(os.listdir(parent))
    # The runner configuration is deliberately prepared before the brief
    # source-freeze window, but no dump, receipt or prior attempt may exist.
    require('config.json' in names and names <= {'config.json', 'runner-config.json'}, 'output_directory_not_empty')
    if 'runner-config.json' in names:
        runner = os.lstat(os.path.join(parent, 'runner-config.json'))
        require(stat.S_ISREG(runner.st_mode) and runner.st_uid == 0 and runner.st_gid == 0 and runner.st_nlink == 1 and stat.S_IMODE(runner.st_mode) == 0o600, 'unsafe_runner_config')
    return value, parent


def docker(*args):
    result = subprocess.run([DOCKER, '--host', 'unix:///var/run/docker.sock', '--config', '/dev/null', *args], env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=False)
    require(result.returncode == 0 and len(result.stdout) <= 1024 * 1024, 'docker_inspection_failed')
    return result.stdout


def inspect_source(config):
    fmt = '{{json .Id}}\t{{json .Image}}\t{{json .State.Running}}\t{{json .Mounts}}'
    parts = docker('inspect', '--format', fmt, config['sourceContainerId']).decode('utf-8').strip().split('\t')
    require(len(parts) == 4, 'source_inspection_failed')
    ident, image, running, all_mounts = [json.loads(item, object_pairs_hook=unique) for item in parts]
    require(ident == config['sourceContainerId'] and image == config['sourceImageId'] and running is True and type(all_mounts) is list, 'source_container_changed')
    mounts = [item for item in all_mounts if item.get('Destination') == '/var/lib/postgresql/data']
    require(len(mounts) == 1 and mounts[0].get('Type') == 'volume' and mounts[0].get('Name') == config['sourceVolumeName'] and mounts[0].get('RW') is True, 'source_volume_changed')


def command(config, binary, *args):
    return [DOCKER, '--host', 'unix:///var/run/docker.sock', '--config', '/dev/null', 'exec', '-i', '--user', '70:70', config['sourceContainerId'], binary, *args]


def query(export):
    tables = ','.join("'%s'" % name for name in TABLES)
    sequences = ','.join("'%s',(SELECT last_value::text||':'||is_called::text FROM public.\"%s\")" % (name, name) for name in SEQUENCES)
    snapshot = ",'snapshotId',pg_export_snapshot()" if export else ''
    return ("SELECT json_build_object('backendPid',pg_backend_pid(),"
            "'backendStartEpochMicros',(SELECT (extract(epoch FROM backend_start)*1000000)::numeric(30,0)::text FROM pg_catalog.pg_stat_activity WHERE pid=pg_backend_pid()),"
            "'databaseOid',(SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()),"
            "'systemIdentifier',(SELECT system_identifier::text FROM pg_catalog.pg_control_system()),"
            "'databaseName',current_database(),'userName',current_user,'inRecovery',pg_is_in_recovery(),"
            "'serverVersion',current_setting('server_version_num')::int,"
            "'unsupportedRoles',(SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname<>'reader' AND left(rolname,3)<>'pg_'),"
            "'largeObjects',(SELECT count(*) FROM pg_catalog.pg_largeobject_metadata),"
            "'locks',(SELECT count(DISTINCT c.relname) FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_class c ON c.oid=l.relation JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE l.pid=pg_backend_pid() AND l.mode='ShareLock' AND l.granted AND n.nspname='public' AND c.relname IN (" + tables + ")),"
            "'sequences',json_build_object(" + sequences + ")" + snapshot + ");")


def transact(proc, sql, timeout):
    marker = 'reader_offline_' + os.urandom(16).hex()
    proc.stdin.write((sql + '\n\\echo ' + marker + '\n').encode('ascii'))
    proc.stdin.flush()
    end = time.monotonic() + timeout
    data = bytearray()
    while time.monotonic() < end:
        require(proc.poll() is None, 'source_connection_lost')
        ready, _, _ = select.select([proc.stdout], [], [], min(1, max(0, end - time.monotonic())))
        if not ready:
            continue
        chunk = os.read(proc.stdout.fileno(), 65536)
        require(chunk, 'source_connection_lost')
        data.extend(chunk)
        require(len(data) <= 65536, 'source_output_limit')
        lines = data.decode('utf-8').splitlines()
        if marker in lines:
            rows = [line for line in lines[:lines.index(marker)] if line.strip()]
            require(len(rows) == 1, 'source_observation_failed')
            return json.loads(rows[0], object_pairs_hook=unique)
    fail('source_observation_timeout')


def validate(value, prior=None):
    require(type(value) is dict and type(value.get('backendPid')) is int and value['backendPid'] > 1 and value.get('locks') == 6 and 160000 <= value.get('serverVersion', 0) < 170000, 'source_locks_missing')
    require(value.get('databaseName') == 'reader' and value.get('userName') == 'reader' and value.get('inRecovery') is False and value.get('unsupportedRoles') == 0 and value.get('largeObjects') == 0, 'unsupported_source_database')
    require(all(type(value.get(key)) is str and re.fullmatch(r'[1-9][0-9]{0,19}', value[key]) for key in ('databaseOid', 'systemIdentifier', 'backendStartEpochMicros')), 'source_identity_invalid')
    sequences = value.get('sequences')
    require(type(sequences) is dict and set(sequences) == set(SEQUENCES) and all(type(item) is str and re.fullmatch(r'[0-9]+:(?:true|false)', item) for item in sequences.values()), 'source_sequences_invalid')
    if prior is not None:
        require(all(value.get(key) == prior.get(key) for key in ('backendPid', 'backendStartEpochMicros', 'databaseOid', 'systemIdentifier', 'sequences')), 'source_changed_during_freeze')


def write_new(directory, name, value):
    directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory_fd)
        try:
            data = (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
            view = memoryview(data)
            while view:
                count = os.write(fd, view)
                require(count > 0, 'receipt_write_failed')
                view = view[count:]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


def export_dump(config, directory, snapshot):
    require(re.fullmatch(r'[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+', snapshot) is not None, 'source_snapshot_invalid')
    target = os.path.join(directory, 'reader.dump')
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    proc = subprocess.Popen(command(config, '/usr/local/bin/pg_dump', '-Fc', '--snapshot=' + snapshot, '--no-password', '-h', '/var/run/postgresql', '-U', 'reader', '-d', 'reader'), env=ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    digest, size = hashlib.sha256(), 0
    try:
        deadline = time.monotonic() + 1200
        while True:
            require(time.monotonic() < deadline, 'source_dump_timeout')
            available, _, _ = select.select([proc.stdout], [], [], 1)
            if not available:
                continue
            chunk = os.read(proc.stdout.fileno(), 1024 * 1024)
            if not chunk:
                break
            size += len(chunk)
            require(size <= 8 * 1024 * 1024 * 1024, 'source_dump_limit')
            digest.update(chunk)
            view = memoryview(chunk)
            while view:
                written = os.write(fd, view)
                require(written > 0, 'source_dump_failed')
                view = view[written:]
        require(proc.wait(timeout=120) == 0 and size > 0, 'source_dump_failed')
        os.fsync(fd)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        os.close(fd)
    return {'path': target, 'bytes': size, 'sha256': digest.hexdigest()}


def handle_signal(_number, _frame):
    global stop
    stop = True


def main():
    require(os.geteuid() == 0 and len(sys.argv) == 2, 'invalid_arguments')
    config, directory = read_config(sys.argv[1])
    inspect_source(config)
    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    proc = subprocess.Popen(command(config, '/usr/local/bin/psql', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-h', '/var/run/postgresql', '-U', 'reader', '-d', 'reader'), env=ENV, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
    initial = None
    try:
        locks = ','.join('public."%s"' % name for name in TABLES)
        initial = transact(proc, "BEGIN ISOLATION LEVEL REPEATABLE READ; SET LOCAL lock_timeout='120s'; SET LOCAL idle_in_transaction_session_timeout=0; SET LOCAL TIME ZONE 'UTC'; LOCK TABLE " + locks + ' IN SHARE MODE; ' + query(True), 130)
        validate(initial)
        dump = export_dump(config, directory, initial.get('snapshotId', ''))
        validate(transact(proc, query(False), 15), initial)
        inspect_source(config)
        with open('/proc/self/stat', 'rt', encoding='ascii') as stream:
            process_stat = stream.read(65537)
        fields = process_stat.rsplit(')', 1)[1].strip().split()
        require(len(fields) > 19 and fields[19].isdecimal(), 'holder_identity_invalid')
        receipt = {'format': 'reader-offline-source-ready/1', 'holderPid': os.getpid(), 'holderStartTicks': fields[19], 'sourceContainerId': config['sourceContainerId'], 'sourceImageId': config['sourceImageId'], 'sourceVolumeName': config['sourceVolumeName'], 'backendPid': initial['backendPid'], 'backendStartEpochMicros': initial['backendStartEpochMicros'], 'databaseOid': initial['databaseOid'], 'systemIdentifier': initial['systemIdentifier'], 'serverVersion': initial['serverVersion'], 'sequences': initial['sequences'], 'dump': dump}
        write_new(directory, 'ready.json', receipt)
        print(json.dumps({'format': receipt['format'], 'holderPid': receipt['holderPid'], 'backendPid': receipt['backendPid'], 'dumpSha256': dump['sha256']}, separators=(',', ':')), flush=True)
        while not stop:
            time.sleep(5)
            if stop:
                break
            validate(transact(proc, query(False), 15), initial)
            inspect_source(config)
    finally:
        if proc.poll() is None:
            try:
                proc.stdin.write(b'ROLLBACK;\n\\q\n')
                proc.stdin.flush()
                proc.wait(timeout=15)
            except Exception:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
        if initial is not None and stop:
            write_new(directory, 'stopped.json', {'format': 'reader-offline-source-stopped/1', 'holderPid': os.getpid(), 'backendPid': initial['backendPid']})


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        code = str(exc) if re.fullmatch(r'[a-z_]+', str(exc)) else 'source_freeze_failed'
        sys.stderr.write(code + '\n')
        sys.exit(1)
