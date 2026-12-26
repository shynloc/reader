"""Explicit isolated Linux PG16 integration test; never targets an existing PG.

The test distribution path is a fixture-only input. The observed program has no
path/endpoint/SQL options, and executes in a private mount namespace with fresh
synthetic /etc, /run, cluster, roles and data. No system packages are installed.
"""
import json
import ast
import hashlib
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

SOURCE = Path(__file__).resolve().parents[1] / 'scripts' / 'host_pg_observer.py'
HOST_OBSERVATION = Path(__file__).resolve().parents[1] / 'scripts' / 'production-host-observation.mjs'
HBA_SNAPSHOT = Path(__file__).resolve().parents[1] / 'scripts' / 'host_hba_snapshot.py'
HBA_BACKUP = Path(__file__).resolve().parents[1] / 'scripts' / 'host_hba_backup.py'


def run(argv, **kwargs):
    return subprocess.run(argv, check=True, capture_output=True, text=True, **kwargs)


def verify_namespace():
    raw = os.environ.pop('READER_TEST_NAMESPACE_FD', '')
    if not raw.isdecimal():
        raise RuntimeError('missing isolated namespace handshake')
    fd = int(raw)
    if not stat.S_ISFIFO(os.fstat(fd).st_mode):
        raise RuntimeError('invalid namespace handshake')
    marker = os.read(fd, 256).decode('ascii').strip().split(':')
    os.close(fd)
    if len(marker) != 3 or not all(item.isdecimal() for item in marker):
        raise RuntimeError('invalid namespace marker')
    parent_pid, dev, inode = map(int, marker)
    if parent_pid != os.getppid():
        raise RuntimeError('namespace parent changed')
    parent = os.stat('/proc/%d/ns/mnt' % parent_pid)
    own = os.stat('/proc/self/ns/mnt')
    init = os.stat('/proc/1/ns/mnt')
    if ((parent.st_dev, parent.st_ino) != (dev, inode)
            or (own.st_dev, own.st_ino) == (dev, inode)
            or (own.st_dev, own.st_ino) == (init.st_dev, init.st_ino)):
        raise RuntimeError('private mount namespace not proven')


def verify_distribution(raw):
    if not re.fullmatch(r'/var/tmp/reader-pg-observer-[A-Za-z0-9_]+', raw):
        raise RuntimeError('synthetic fixture root refused')
    base = Path(raw)
    for parent in (Path('/var'), Path('/var/tmp'), base):
        st = os.lstat(parent)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or stat.S_ISLNK(st.st_mode):
            raise RuntimeError('unsafe fixture ancestor')
        if parent == Path('/var/tmp'):
            if not st.st_mode & stat.S_ISVTX:
                raise RuntimeError('unsafe temporary parent')
        elif st.st_mode & 0o022:
            raise RuntimeError('unsafe fixture ownership or mode')
    pkg = base / 'packages'
    def check_tree(path):
        for item in [path, *path.rglob('*')]:
            st = os.lstat(item)
            if st.st_uid != 0:
                raise RuntimeError('unsafe package owner')
            if stat.S_ISLNK(st.st_mode):
                # The extracted Ubuntu package has exactly this runtime link.
                # Never follow a caller-selected path or an unchecked chain.
                if (item != pkg / 'usr/lib/x86_64-linux-gnu/libpq.so.5'
                        or os.readlink(item) != 'libpq.so.5.16'):
                    raise RuntimeError('unexpected package symlink')
                target = os.lstat(item.parent / 'libpq.so.5.16')
                if not stat.S_ISREG(target.st_mode) or target.st_uid != 0 or target.st_mode & 0o022:
                    raise RuntimeError('unsafe library target')
            elif st.st_mode & 0o022 or not (stat.S_ISREG(st.st_mode) or stat.S_ISDIR(st.st_mode)):
                raise RuntimeError('unsafe package permissions')
    # Verify every ancestor before any binary, library or Python package is used.
    for relative in ('packages', 'packages/usr', 'packages/usr/lib',
                     'packages/usr/lib/postgresql', 'packages/usr/lib/postgresql/16',
                     'packages/usr/lib/python3', 'packages/usr/share', 'packages/usr/share/postgresql'):
        st = os.lstat(base / relative)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o022:
            raise RuntimeError('unsafe package ancestor')
    for relative in ('usr/lib/postgresql/16/bin', 'usr/lib/x86_64-linux-gnu',
                     'usr/lib/python3/dist-packages', 'usr/share/postgresql/16'):
        check_tree(pkg / relative)
    return base


def inside():
    verify_namespace()
    if os.geteuid() != 0:
        raise RuntimeError('isolated root required')
    base = verify_distribution(os.environ['READER_TEST_PG_ROOT'])
    pkg = base / 'packages'
    bindir = pkg / 'usr/lib/postgresql/16/bin'
    for name in ('initdb', 'pg_ctl', 'postgres'):
        if not (bindir / name).is_file():
            raise RuntimeError('fixture PostgreSQL absent')
    run(['mount', '--make-rprivate', '/'])
    run(['mount', '-t', 'tmpfs', '-o', 'mode=0755', 'tmpfs', '/run'])
    run(['mount', '-t', 'tmpfs', '-o', 'mode=0755', 'tmpfs', '/etc'])
    run(['mount', '-t', 'tmpfs', '-o', 'mode=0755', 'tmpfs', '/usr/local'])
    run(['mount', '-t', 'tmpfs', '-o', 'mode=0755', 'tmpfs', '/var/lib'])
    run(['mount', '-t', 'securityfs', 'securityfs', '/sys/kernel/security'])
    run(['mount', '--bind', str(pkg / 'usr/lib/python3/dist-packages'), '/usr/lib/python3/dist-packages'])
    trusted_code = Path('/usr/local/lib/reader-workbench'); trusted_code.mkdir(parents=True)
    for source in (HBA_SNAPSHOT, HBA_BACKUP):
        target_code = trusted_code / source.name
        shutil.copyfile(source, target_code); target_code.chmod(0o644)
        assert hashlib.sha256(target_code.read_bytes()).digest() == hashlib.sha256(source.read_bytes()).digest()
    backup_storage = Path(tempfile.mkdtemp(prefix='backup-storage-', dir=base))
    backup_storage.chmod(0o700)
    backup_dir = Path('/var/lib/reader-workbench/hba-backup'); backup_dir.mkdir(parents=True, mode=0o700)
    run(['mount', '--bind', str(backup_storage), str(backup_dir)])
    backup_lock = backup_dir / '.lock'; backup_lock.write_bytes(b''); backup_lock.chmod(0o600)
    Path('/etc/passwd').write_text('root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n')
    Path('/etc/group').write_text('root:x:0:\nnogroup:x:65534:\n')
    socket_dir = Path('/run/reader-workbench/pg')
    socket_dir.mkdir(parents=True)
    os.chown(socket_dir, 0, 65534); socket_dir.chmod(0o770)
    hba_dir = Path('/run/reader-workbench/hba'); hba_dir.mkdir(mode=0o755)
    hba = hba_dir / 'pg_hba.conf'
    hba_original = b'local all all trust\n'
    hba.write_bytes(hba_original); os.chown(hba, 0, 65534); hba.chmod(0o640)
    config_dir = Path('/etc/reader-workbench'); config_dir.mkdir(mode=0o700)
    fixture = Path(tempfile.mkdtemp(prefix='observer-test-', dir=base))
    os.chown(fixture, 65534, 65534); fixture.chmod(0o700)
    data = fixture / 'db'
    env = {'PATH': '/usr/bin:/bin', 'LC_ALL': 'C',
           'LD_LIBRARY_PATH': str(pkg / 'usr/lib/x86_64-linux-gnu')}
    child_options = {'user': 65534, 'group': 65534, 'extra_groups': [], 'env': env, 'timeout': 90}
    server = None; clients = []; safe_cleanup = False
    log = open(fixture / 'pg.log', 'wb')
    def start_server():
        nonlocal server
        if server is not None:
            raise RuntimeError('prior server still owned')
        server = subprocess.Popen([str(bindir / 'postgres'), '-D', str(data), '-k', str(socket_dir),
                                   '-h', '', '-p', '5432', '-c', 'max_prepared_transactions=40',
                                   '-c', 'max_connections=50', '-c', 'shared_buffers=16MB',
                                   '-c', 'hba_file=/run/reader-workbench/hba/pg_hba.conf'],
                                  user=65534, group=65534, extra_groups=[], env=env,
                                  start_new_session=True, stdin=subprocess.DEVNULL,
                                  stdout=log, stderr=log)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if server.poll() is not None:
                raise RuntimeError('synthetic PostgreSQL exited during start')
            ready = subprocess.run([str(bindir / 'pg_isready'), '-h', str(socket_dir), '-p', '5432'],
                                   env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            if ready.returncode == 0:
                return
            time.sleep(0.1)
        raise RuntimeError('synthetic PostgreSQL readiness timed out')
    def stop_server():
        nonlocal server
        if server is None:
            return
        owned = server
        if owned.poll() is None:
            owned.send_signal(signal.SIGTERM)
        try:
            owned.wait(timeout=20)
        except subprocess.TimeoutExpired:
            owned.kill(); owned.wait(timeout=10)
            raise RuntimeError('synthetic PostgreSQL required forced stop; preserve fixture')
        try:
            os.killpg(owned.pid, 0)
        except ProcessLookupError:
            server = None
            return
        raise RuntimeError('synthetic PostgreSQL process group remains; preserve fixture')
    try:
        run([str(bindir / 'initdb'), '-D', str(data), '-L', str(pkg / 'usr/share/postgresql/16'),
             '--username=postgres', '--auth=trust', '--no-locale', '--encoding=UTF8'], **child_options)
        start_server()
        # This is a synthetic local-only cluster; trust authentication is not a
        # recommendation or proof of the eventual production authentication.
        import ctypes
        ctypes.CDLL(str(pkg / 'usr/lib/x86_64-linux-gnu/libpq.so.5'), mode=ctypes.RTLD_GLOBAL)
        import psycopg2
        admin = psycopg2.connect(host=str(socket_dir), port=5432, dbname='postgres', user='postgres'); clients.append(admin)
        admin.autocommit = True
        with admin.cursor() as cur:
            cur.execute('CREATE ROLE reader_observer LOGIN INHERIT')
            cur.execute('CREATE ROLE reader LOGIN')
            cur.execute('GRANT pg_read_all_stats TO reader_observer')
            cur.execute('GRANT pg_read_all_settings TO reader_observer')
            cur.execute('REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC')
            cur.execute('GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO reader_observer')
            cur.execute('GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO reader')
            cur.execute('CREATE DATABASE reader')
            cur.execute("SELECT (pg_catalog.pg_control_system()).system_identifier::text,(SELECT oid::text FROM pg_catalog.pg_database WHERE datname='reader')")
            system_id, database_oid = cur.fetchone()
        admin_reader = psycopg2.connect(host=str(socket_dir), port=5432, dbname='reader', user='postgres'); clients.append(admin_reader)
        admin_reader.autocommit = True
        with admin_reader.cursor() as cur:
            cur.execute('REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC')
            cur.execute('GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO reader_observer')
            cur.execute('GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO reader')
            cur.execute('CREATE SCHEMA synthetic_shadow')
            cur.execute('GRANT USAGE ON SCHEMA synthetic_shadow TO reader_observer')
            cur.execute('GRANT USAGE ON SCHEMA synthetic_shadow TO reader')
            cur.execute("CREATE FUNCTION synthetic_shadow.current_database() RETURNS text LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic database shadow invoked'; END$$")
            cur.execute("CREATE FUNCTION synthetic_shadow.current_setting(text) RETURNS text LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic setting shadow invoked'; END$$")
            cur.execute("CREATE FUNCTION synthetic_shadow.shadow_eq(pg_catalog.name,pg_catalog.name) RETURNS pg_catalog.bool LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic equality shadow invoked'; END$$")
            cur.execute('CREATE OPERATOR synthetic_shadow.= (LEFTARG=pg_catalog.name, RIGHTARG=pg_catalog.name, FUNCTION=synthetic_shadow.shadow_eq)')
            cur.execute("CREATE FUNCTION synthetic_shadow.shadow_multiply(pg_catalog.numeric,pg_catalog.int4) RETURNS pg_catalog.numeric LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'synthetic multiplication shadow invoked'; END$$")
            cur.execute('CREATE OPERATOR synthetic_shadow.* (LEFTARG=pg_catalog.numeric, RIGHTARG=pg_catalog.int4, FUNCTION=synthetic_shadow.shadow_multiply)')
            cur.execute('ALTER ROLE reader_observer SET search_path = synthetic_shadow, pg_catalog')
            cur.execute('ALTER ROLE reader SET search_path = synthetic_shadow, pg_catalog')
        # First prove this role's ordinary search path really resolves both
        # dangerous names to our synthetic functions. Each one always raises;
        # a successful observer run below therefore proves neither was called.
        shadow_probe = psycopg2.connect(host=str(socket_dir), port=5432, dbname='reader', user='reader_observer')
        clients.append(shadow_probe); shadow_probe.autocommit = True
        for expression, marker in (("current_database()", 'synthetic database shadow invoked'),
                                   ("current_setting('server_version_num')", 'synthetic setting shadow invoked')):
            try:
                with shadow_probe.cursor() as cur:
                    cur.execute('SELECT ' + expression)
            except psycopg2.Error as error:
                assert error.pgcode == 'P0001' and marker in str(error)
            else:
                raise AssertionError('synthetic shadow function was not reached')
        shadow_probe.close(); clients.remove(shadow_probe)
        reader_probe = psycopg2.connect(host=str(socket_dir), port=5432, dbname='reader', user='reader')
        clients.append(reader_probe); reader_probe.autocommit = True
        for expression, marker in (("current_database()", 'synthetic database shadow invoked'),
                                   ("current_setting('server_version_num')", 'synthetic setting shadow invoked'),
                                   ("'x'::pg_catalog.name = 'x'::pg_catalog.name", 'synthetic equality shadow invoked'),
                                   ("1::pg_catalog.numeric * 1::pg_catalog.int4", 'synthetic multiplication shadow invoked')):
            try:
                with reader_probe.cursor() as cur:
                    cur.execute('SELECT ' + expression)
            except psycopg2.Error as error:
                assert error.pgcode == 'P0001' and marker in str(error)
            else:
                raise AssertionError('synthetic host-observation shadow was not reached')
        reader_probe.close(); clients.remove(reader_probe)
        # Extract the exact fixed SQL and wrapper from the shipped JS source.
        # Only this isolated test changes the executable and socket location.
        host_source = HOST_OBSERVATION.read_text(encoding='utf8')
        query_match = re.search(r"database:\{kind:'postgres'.*?,sql:(\"[^\"]+\")\}", host_source)
        wrapper_match = re.search(r"const sql=('([^']*)')\+fixedObservationRequests\.database\.sql\+('([^']*)');", host_source)
        assert query_match and wrapper_match
        query = json.loads(query_match.group(1))
        wrapped = ast.literal_eval(wrapper_match.group(1)) + query + ast.literal_eval(wrapper_match.group(3))
        poisoned_env = {**env, 'PGOPTIONS': '-c search_path=synthetic_shadow,pg_catalog',
                        'PGHOST': '/untrusted', 'PGPORT': '12', 'PGUSER': 'wrong', 'PGDATABASE': 'wrong'}
        clean_env = ['/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'HOME=/dev/null', 'LANG=C', 'LC_ALL=C',
                     'PGPASSFILE=/dev/null/pgpass', 'PGCONNECT_TIMEOUT=3', 'LD_LIBRARY_PATH='+env['LD_LIBRARY_PATH']]
        env_result = run([*clean_env, '/usr/bin/env'], env=poisoned_env, timeout=15).stdout
        assert all(not line.startswith(('PGOPTIONS=', 'PGHOST=', 'PGPORT=', 'PGUSER=', 'PGDATABASE='))
                   for line in env_result.splitlines())
        command = [*clean_env,
                   str(bindir / 'psql'), '-X', '-q', '-t', '-A', '-F', '\t', '-v', 'ON_ERROR_STOP=1',
                   '-h', str(socket_dir), '-p', '5432', '-U', 'reader', '-d', 'reader', '-c', wrapped]
        pg_result = run(command, env=poisoned_env, timeout=15)
        fields = pg_result.stdout.strip().split('\t')
        assert len(fields) == 6 and fields[0] == 'reader' and fields[1] == database_oid
        assert fields[2] == system_id and fields[3].startswith('16') and fields[4] == 'reader' and fields[5].isdigit()
        with admin_reader.cursor() as cur:
            cur.execute("SELECT (EXTRACT(EPOCH FROM pg_catalog.pg_postmaster_start_time()) * 1000000)::numeric(30,0)::text")
            assert fields[5] == cur.fetchone()[0]
        config = config_dir / 'pg-observer.json'
        target = {'version': 1, 'systemIdentifier': system_id, 'databaseOid': database_oid,
                  'serverUid': 65534, 'serverGid': 65534}
        config.write_text(json.dumps(target)); config.chmod(0o600)
        def snapshot(ok=True, args=()):
            proc = subprocess.run(['/usr/bin/python3', '-I', str(HBA_SNAPSHOT), *args], env=env,
                                  capture_output=True, text=True, timeout=15)
            if ok:
                assert proc.returncode == 0, (proc.returncode, proc.stderr)
                result = json.loads(proc.stdout)
                assert result['ok'] and not result['snapshot']['loadedRulesVerified']
                assert not result['snapshot']['continuousFenceVerified']
                assert not result['snapshot']['productionReleaseReady']
                return result['snapshot']
            assert proc.returncode != 0, proc.stdout
            assert proc.stderr.strip() == '{"ok":false,"code":"hba_snapshot_unavailable"}'
        before_atime = hba.stat()
        os.utime(hba, ns=(1000000000, before_atime.st_mtime_ns))
        hba_sample = snapshot()
        assert hba.stat().st_atime_ns == 1000000000 and hba_sample['fileAtimeNs'] == '1000000000'
        assert hba_sample['hbaSha256'] == hashlib.sha256(hba_original).hexdigest()
        assert hba_sample['hbaBytes'] == len(hba_original) and hba_sample['fileMode'] == '0640'
        assert hba_sample['peerFileIdentityMatched'] is True
        assert hba_sample['externalHbaFiles'] is False and hba_sample['hbaSyntaxValidated'] is False
        snapshot(False, ('--path', '/tmp/untrusted'))
        unprivileged = subprocess.run(['/usr/bin/python3', '-I', str(HBA_SNAPSHOT)], env=env,
                                      user=65534, group=65534, extra_groups=[], capture_output=True, text=True, timeout=15)
        assert unprivileged.returncode != 0 and unprivileged.stderr.strip() == '{"ok":false,"code":"hba_snapshot_unavailable"}'
        wrong_namespace = subprocess.run(['/usr/bin/unshare', '--mount', '--', '/usr/bin/python3', '-I',
                                          str(HBA_SNAPSHOT)], env=env, capture_output=True, text=True, timeout=15)
        assert wrong_namespace.returncode != 0 and wrong_namespace.stderr.strip() == '{"ok":false,"code":"hba_snapshot_unavailable"}'
        # No reload: the server's loaded trust rule remains usable even while the
        # on-disk file contains reject, proving a snapshot is not loaded state.
        hba.write_bytes(b'local all all reject\n')
        changed = snapshot()
        assert changed['hbaSha256'] == hashlib.sha256(b'local all all reject\n').hexdigest()
        assert changed['hbaSha256'] != hba_sample['hbaSha256']
        for invalid in (b'include other.conf\n', b'include_if_exists other.conf\n',
                        b'include_dir conf.d\n', b'local all @users trust\n',
                        b'local all all \\\ntrust\n', b'local "all" all trust\n',
                        b'# unicode: \xe4\xb8\xad\nlocal all all trust\n'):
            hba.write_bytes(invalid); snapshot(False)
        hba.write_bytes(hba_original); hba.chmod(0o666); snapshot(False); hba.chmod(0o640)
        os.chown(hba, 65534, 65534); snapshot(False); os.chown(hba, 0, 65534)
        hba_real = hba_dir / 'real'; hba.rename(hba_real); hba.symlink_to(hba_real.name)
        snapshot(False); hba.unlink(); os.link(hba_real, hba); snapshot(False); hba.unlink(); hba_real.rename(hba)
        hba_real = hba_dir / 'real'; hba.rename(hba_real); os.mkfifo(hba, 0o640)
        snapshot(False); hba.unlink(); hba_real.rename(hba)
        hba_moved = hba_dir.with_name('hba-original'); hba_dir.rename(hba_moved); hba_dir.symlink_to(hba_moved.name)
        snapshot(False); hba_dir.unlink(); hba_moved.rename(hba_dir)
        os.setxattr(hba, 'user.fixture', b'1'); snapshot(False); os.removexattr(hba, 'user.fixture')
        with admin.cursor() as cur:
            cur.execute('REVOKE pg_read_all_settings FROM reader_observer')
        snapshot(False)
        with admin.cursor() as cur:
            cur.execute('GRANT pg_read_all_settings TO reader_observer')
        snapshot()
        backup_exe = trusted_code / 'host_hba_backup.py'
        injected_path = subprocess.run(['/usr/bin/python3', '-I', str(backup_exe), '--path', '/tmp/not-a-target'],
                                       env=env, capture_output=True, text=True, timeout=20)
        assert injected_path.returncode != 0 and json.loads(injected_path.stderr)['code'] == 'hba_backup_unavailable'
        assert sorted(item.name for item in backup_dir.iterdir()) == ['.lock']
        lsm_names = Path('/sys/kernel/security/lsm').read_text(encoding='ascii').strip().split(',')
        if 'selinux' in lsm_names:
            original_stat = hba.stat()
            rejected = subprocess.run(['/usr/bin/python3', '-I', str(backup_exe)], env=env,
                                      capture_output=True, text=True, timeout=30)
            assert rejected.returncode != 0 and not rejected.stdout
            assert json.loads(rejected.stderr)['code'] == 'hba_backup_unavailable'
            assert sorted(item.name for item in backup_dir.iterdir()) == ['.lock']
            after_stat = hba.stat()
            assert (after_stat.st_ino, after_stat.st_size, after_stat.st_atime_ns, after_stat.st_mtime_ns,
                    after_stat.st_ctime_ns) == (original_stat.st_ino, original_stat.st_size, original_stat.st_atime_ns,
                                                original_stat.st_mtime_ns, original_stat.st_ctime_ns)
            print('HBA_BACKUP_UNSUPPORTED: SELinux LSM present; positive and failure-path acceptance not run')
        else:
            limited = subprocess.run(['/usr/sbin/capsh', '--drop=cap_sys_admin', '--', '-c',
                                      '/usr/bin/python3 -I /usr/local/lib/reader-workbench/host_hba_backup.py'],
                                     env=env, capture_output=True, text=True, timeout=20)
            assert limited.returncode != 0 and limited.stderr.strip().endswith('{"ok":false,"code":"hba_backup_unavailable"}')
            assert sorted(item.name for item in backup_dir.iterdir()) == ['.lock']
            run(['umount', '/sys/kernel/security'])
            hidden_lsm = subprocess.run(['/usr/bin/python3', '-I', str(backup_exe)], env=env,
                                        capture_output=True, text=True, timeout=20)
            assert hidden_lsm.returncode != 0 and json.loads(hidden_lsm.stderr)['code'] == 'hba_backup_unavailable'
            assert sorted(item.name for item in backup_dir.iterdir()) == ['.lock']
            run(['mount', '-t', 'securityfs', 'securityfs', '/sys/kernel/security'])
            run(['mount', '-t', 'tmpfs', '-o', 'mode=0700', 'tmpfs', str(backup_dir)])
            temp_lock = backup_dir / '.lock'; temp_lock.write_bytes(b''); temp_lock.chmod(0o600)
            volatile = subprocess.run(['/usr/bin/python3', '-I', str(backup_exe)], env=env,
                                      capture_output=True, text=True, timeout=20)
            assert volatile.returncode != 0 and json.loads(volatile.stderr)['code'] == 'hba_backup_unavailable'
            run(['umount', str(backup_dir)])
            original_stat = hba.stat()
            backup_proc = subprocess.run(['/usr/bin/python3', '-I', str(backup_exe)], env=env,
                                         capture_output=True, text=True, timeout=30)
            assert backup_proc.returncode == 0, (backup_proc.returncode, backup_proc.stderr)
            backup_result = json.loads(backup_proc.stdout)
            assert backup_result['ok'] and backup_result['result']['backupWritten']
            assert backup_result['result']['backupSha256'] == hashlib.sha256(hba_original).hexdigest()
            assert not backup_result['result']['productionReplaceReady'] and not backup_result['result']['ownerApprovalVerified']
            assert not backup_result['result']['antiRollbackVerified'] and not backup_result['result']['hbaChanged']
            assert (backup_dir / 'original.hba').read_bytes() == hba_original
            manifest = json.loads((backup_dir / 'manifest.json').read_text())
            assert manifest['source']['fileAtimeNs'] == str(original_stat.st_atime_ns)
            assert manifest['source']['fileMode'] == '0640' and manifest['status'] == 'requires_independent_review'
            assert manifest['source']['parentInode'] == str(hba_dir.stat().st_ino)
            assert manifest['source']['parentDevice'] == str(hba_dir.stat().st_dev)
            for name in ('intent.json', 'original.hba', 'manifest.json'):
                info = (backup_dir / name).stat()
                assert stat.S_IMODE(info.st_mode) == 0o600 and info.st_uid == 0 and info.st_gid == 0
            after_stat = hba.stat()
            assert (after_stat.st_dev, after_stat.st_ino, after_stat.st_uid, after_stat.st_gid, after_stat.st_mode,
                    after_stat.st_size, after_stat.st_atime_ns, after_stat.st_mtime_ns, after_stat.st_ctime_ns) == (
                    original_stat.st_dev, original_stat.st_ino, original_stat.st_uid, original_stat.st_gid, original_stat.st_mode,
                    original_stat.st_size, original_stat.st_atime_ns, original_stat.st_mtime_ns, original_stat.st_ctime_ns)
            assert hba.read_bytes() == hba_original
            # hba.read_bytes above may update atime; reset only the synthetic file.
            os.utime(hba, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))
            again = subprocess.run(['/usr/bin/python3', '-I', str(backup_exe)], env=env,
                                   capture_output=True, text=True, timeout=30)
            assert again.returncode != 0 and json.loads(again.stderr)['code'] == 'hba_backup_unavailable'
            for name in ('intent.json', 'original.hba', 'manifest.json'):
                (backup_dir / name).unlink()
            # Test-only process injection; the delivered backup program has no seam.
            for fail_at in (1, 2, 3, 4, 5, 6):
                fault = ("import os,runpy\nreal=os.fsync\nn=[0]\n"
                         "def injected(fd):\n n[0]+=1\n if n[0]==%d: raise OSError('synthetic fsync')\n return real(fd)\n"
                         "os.fsync=injected\nrunpy.run_path('/usr/local/lib/reader-workbench/host_hba_backup.py',run_name='__main__')\n") % fail_at
                failed = subprocess.run(['/usr/bin/python3', '-I', '-c', fault], env=env,
                                        capture_output=True, text=True, timeout=30)
                assert failed.returncode != 0 and json.loads(failed.stderr)['code'] == 'hba_backup_unavailable'
                assert not failed.stdout
                retry = subprocess.run(['/usr/bin/python3', '-I', str(backup_exe)], env=env,
                                       capture_output=True, text=True, timeout=30)
                assert retry.returncode != 0 and json.loads(retry.stderr)['code'] == 'hba_backup_unavailable'
                for name in ('intent.json', 'original.hba', 'manifest.json'):
                    candidate = backup_dir / name
                    if candidate.exists(): candidate.unlink()
            kill_code = ("import os,runpy,signal\nreal=os.write\ndef killed(fd,data):\n"
                         " real(fd,data[:7]); os.kill(os.getpid(),signal.SIGKILL)\n"
                         "os.write=killed\nrunpy.run_path('/usr/local/lib/reader-workbench/host_hba_backup.py',run_name='__main__')\n")
            killed = subprocess.run(['/usr/bin/python3', '-I', '-c', kill_code], env=env,
                                    capture_output=True, text=True, timeout=30)
            assert killed.returncode == -signal.SIGKILL and not killed.stdout
            retry = subprocess.run(['/usr/bin/python3', '-I', str(backup_exe)], env=env,
                                   capture_output=True, text=True, timeout=30)
            assert retry.returncode != 0 and json.loads(retry.stderr)['code'] == 'hba_backup_unavailable'
            for name in ('intent.json', 'original.hba', 'manifest.json'):
                candidate = backup_dir / name
                if candidate.exists(): candidate.unlink()
            for kill_at, after_fsync in ((5, False), (6, True)):
                fault = ("import os,runpy,signal\nreal=os.fsync\nn=[0]\n"
                         "def killed(fd):\n n[0]+=1\n"
                         " if n[0]==%d and not %s: os.kill(os.getpid(),signal.SIGKILL)\n"
                         " value=real(fd)\n if n[0]==%d and %s: os.kill(os.getpid(),signal.SIGKILL)\n return value\n"
                         "os.fsync=killed\nrunpy.run_path('/usr/local/lib/reader-workbench/host_hba_backup.py',run_name='__main__')\n"
                         ) % (kill_at, after_fsync, kill_at, after_fsync)
                stopped = subprocess.run(['/usr/bin/python3', '-I', '-c', fault], env=env,
                                         capture_output=True, text=True, timeout=30)
                assert stopped.returncode == -signal.SIGKILL and not stopped.stdout
                retry = subprocess.run(['/usr/bin/python3', '-I', str(backup_exe)], env=env,
                                       capture_output=True, text=True, timeout=30)
                assert retry.returncode != 0 and json.loads(retry.stderr)['code'] == 'hba_backup_unavailable'
                for name in ('intent.json', 'original.hba', 'manifest.json'):
                    candidate = backup_dir / name
                    if candidate.exists(): candidate.unlink()
        def observe(ok=True, args=(), extra_env=None, **run_options):
            execution_env = {**env, **(extra_env or {})}
            proc = subprocess.run(['/usr/bin/python3', '-I', str(SOURCE), *args], env=execution_env,
                                  **run_options,
                                  capture_output=True, text=True, timeout=15)
            if ok:
                assert proc.returncode == 0, (proc.returncode, proc.stderr)
                result = json.loads(proc.stdout)
                assert result['ok'] and not result['sample']['continuousFenceVerified']
                assert not result['sample']['productionReleaseReady']
                return result['sample']
            assert proc.returncode != 0, proc.stdout
            assert proc.stderr, ('missing diagnostic', proc.returncode)
            assert proc.stderr.strip() == '{"ok":false,"code":"observer_unavailable"}', (proc.returncode, proc.stderr[:500])
        sample = observe()
        assert sample['systemIdentifier'] == system_id and sample['databaseOid'] == database_oid
        assert sample['serverVersion'].startswith('16') and sample['peerUid'] == 65534
        assert any(row[0] == sample['observerPid'] for row in sample['sessions'])
        assert not sample['preparedTransactions']
        observe(False, ('--target', '/tmp/untrusted'))
        observe(extra_env={'PGHOST': '/tmp/untrusted', 'PGPORT': '1234', 'PGDATABASE': 'wrong', 'PGUSER': 'wrong'})
        observe(False, user=65534, group=65534, extra_groups=[])
        other = psycopg2.connect(host=str(socket_dir), port=5432, dbname='postgres', user='postgres'); clients.append(other)
        other_pid = other.get_backend_pid()
        sample = observe()
        assert any(row[0] == other_pid and row[2] != database_oid for row in sample['sessions'])
        with admin.cursor() as cur:
            cur.execute('CREATE TABLE public.fixture_value(value integer)')
        other.autocommit = True
        with other.cursor() as cur:
            cur.execute('BEGIN'); cur.execute('INSERT INTO public.fixture_value VALUES (1)')
            cur.execute("PREPARE TRANSACTION 'synthetic-only'")
        other.close(); clients.remove(other)
        sample = observe()
        assert len(sample['preparedTransactions']) == 1
        assert sample['preparedTransactions'][0][2] != database_oid
        assert all(row[0] != other_pid for row in sample['sessions'])
        with admin.cursor() as cur:
            cur.execute("ROLLBACK PREPARED 'synthetic-only'")
            cur.execute('REVOKE pg_read_all_stats FROM reader_observer')
        observe(False)
        with admin.cursor() as cur:
            cur.execute('ALTER ROLE reader_observer NOINHERIT')
            cur.execute('GRANT pg_read_all_stats TO reader_observer')
        observe(False)
        with admin.cursor() as cur:
            cur.execute('REVOKE pg_read_all_stats FROM reader_observer')
            cur.execute('ALTER ROLE reader_observer INHERIT')
            cur.execute('GRANT pg_read_all_stats TO reader_observer')
        with admin_reader.cursor() as cur:
            cur.execute('REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM reader_observer')
        observe(False)
        with admin_reader.cursor() as cur:
            cur.execute('GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO reader_observer')
        observe()
        config.write_text(json.dumps({**target, 'databaseOid': '1'})); config.chmod(0o600)
        observe(False)
        config.write_text(json.dumps({**target, 'serverUid': 1000})); config.chmod(0o600)
        observe(False)
        config.write_text(json.dumps(target)); config.chmod(0o666)
        observe(False)
        config.chmod(0o600)
        original = config_dir / 'original'
        config.rename(original); config.symlink_to(original.name)
        observe(False)
        config.unlink(); original.rename(config)
        poison = Path('/run/reader-workbench/no-password-file')
        poison.write_text('fixture'); observe(False); poison.unlink()
        with admin.cursor() as cur:
            for index in range(33):
                cur.execute('BEGIN'); cur.execute('INSERT INTO public.fixture_value VALUES (2)')
                cur.execute("PREPARE TRANSACTION 'synthetic-overflow-%d'" % index)
        observe(False)
        with admin.cursor() as cur:
            for index in range(33):
                cur.execute("ROLLBACK PREPARED 'synthetic-overflow-%d'" % index)
        for _ in range(33):
            clients.append(psycopg2.connect(host=str(socket_dir), port=5432, dbname='postgres', user='postgres'))
        observe(False)
        for conn in clients:
            conn.close()
        clients.clear()
        before = observe(); hba_before = snapshot()
        stop_server()
        start_server()
        after = observe(); hba_after = snapshot()
        assert before['systemIdentifier'] == after['systemIdentifier']
        assert before['postmasterStart'] != after['postmasterStart']
        assert hba_before['systemIdentifier'] == hba_after['systemIdentifier']
        assert hba_before['postmasterStartTicks'] != hba_after['postmasterStartTicks']
        print('PASS: actual fixed-program PG16 HBA snapshot, identity, sessions, prepared transaction, privileges, target and overflow')
        safe_cleanup = True
    finally:
        for conn in clients:
            try:
                conn.close()
            except Exception:
                safe_cleanup = False
        try:
            stop_server()
        finally:
            log.close()
        # Remove only the freshly created, fixed-parent synthetic fixture.
        if safe_cleanup and fixture.parent == base and fixture.name.startswith('observer-test-'):
            shutil.rmtree(fixture)
            run(['umount', str(backup_dir)])
            if backup_storage.parent == base and backup_storage.name.startswith('backup-storage-'):
                shutil.rmtree(backup_storage)


if __name__ == '__main__':
    if len(sys.argv) == 2 and sys.argv[1] == '--namespace-child':
        inside()
    elif len(sys.argv) == 1 and os.geteuid() == 0 and sys.platform == 'linux':
        root = os.environ.get('READER_TEST_PG_ROOT', '')
        verify_distribution(root)
        namespace = os.stat('/proc/self/ns/mnt')
        reader, writer = os.pipe()
        os.write(writer, ('%d:%d:%d' % (os.getpid(), namespace.st_dev, namespace.st_ino)).encode('ascii'))
        os.close(writer)
        env = {'PATH': '/usr/bin:/bin', 'READER_TEST_PG_ROOT': root,
               'READER_TEST_NAMESPACE_FD': str(reader), 'PYTHONDONTWRITEBYTECODE': '1'}
        try:
            completed = subprocess.run(['unshare', '--mount', '--', '/usr/bin/python3',
                                        str(Path(__file__).resolve()), '--namespace-child'], env=env,
                                       pass_fds=(reader,))
        finally:
            os.close(reader)
        sys.exit(completed.returncode)
    else:
        raise SystemExit('explicit isolated Linux root test only')
