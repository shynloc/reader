#!/usr/bin/python3 -I
"""Durable quarantine of explicitly reviewed writer services and containers.

Host controller building block, not a complete PostgreSQL/media fence and NOT
an authority to open the production gate. The caller must independently bind
and approve the exact policy and account for every host/remote writer. This
module never starts or unmasks anything, reloads PostgreSQL, opens the gate,
executes a migration, or changes any infrastructure on import.

The host must provision /etc/reader-workbench/quarantine.json and the existing
HostMaintenanceJournal genesis through a separate approved procedure. The
journal genesis binds the exact policy bytes by SHA-256. Runtime failures leave
already masked/stopped writers as they are. Automatic reversal is forbidden.
"""
import hashlib
import json
import os
import re
import stat
import subprocess
import sys

import host_maintenance_journal as journal
import host_hba_backup as backup

_HEX = re.compile(r'^[0-9a-f]{64}$')
_UNIT = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,127}\.service$')
_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$')
_PROTECTED_UNITS = frozenset(('docker.service', 'containerd.service', 'postgresql.service', 'sshd.service', 'ssh.service'))
_PROTECTED_NAMES = frozenset(('reader-postgres-1', 'reader-production-release-runner'))
_MAX_POLICY = 65536


class QuarantineError(RuntimeError):
    pass


def _fail():
    raise QuarantineError('Writer quarantine unavailable, unsupported or uncertain.')


def _unique(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            _fail()
        out[key] = value
    return out


def _safe_dir(fd):
    item = os.fstat(fd)
    if (not stat.S_ISDIR(item.st_mode) or item.st_uid != 0 or item.st_gid != 0
            or item.st_mode & 0o7022 or item.st_mode & 0o500 != 0o500
            or not backup._known_xattrs(fd)):
        _fail()
    return item


def _identity(item):
    return (item.st_dev, item.st_ino, item.st_mode, item.st_uid, item.st_gid,
            item.st_nlink, item.st_size, item.st_mtime_ns, item.st_ctime_ns)


def _policy():
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    opened = []
    try:
        root = os.open('/', flags); opened.append(root)
        root_id = _identity(_safe_dir(root)); parent = root; links = []
        for name in ('etc', 'reader-workbench'):
            child = os.open(name, flags, dir_fd=parent); opened.append(child)
            ident = _identity(_safe_dir(child)); links.append((parent, name, child, ident)); parent = child
        fd = os.open('quarantine.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                     | os.O_NONBLOCK | os.O_NOCTTY, dir_fd=parent); opened.append(fd)
        before = os.fstat(fd)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or before.st_gid != 0
                or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) != 0o600
                or not 0 < before.st_size <= _MAX_POLICY or not backup._known_xattrs(fd)):
            _fail()
        data = bytearray()
        while len(data) < before.st_size:
            block = os.read(fd, before.st_size - len(data))
            if not block:
                _fail()
            data.extend(block)
        if (os.read(fd, 1) or _identity(os.fstat(fd)) != _identity(before)
                or _identity(os.stat('quarantine.json', dir_fd=parent, follow_symlinks=False)) != _identity(before)):
            _fail()
        for upper, name, child, ident in links:
            if (_identity(_safe_dir(child)) != ident
                    or _identity(os.stat(name, dir_fd=upper, follow_symlinks=False)) != ident):
                _fail()
        if _identity(_safe_dir(root)) != root_id or _identity(os.stat('/', follow_symlinks=False)) != root_id:
            _fail()
        policy = json.loads(bytes(data).decode('utf8'), object_pairs_hook=_unique)
        if (type(policy) is not dict or set(policy) != {'version', 'generation', 'services', 'containers', 'pgFencePolicySha256', 'ownerPublicKeySha256', 'runnerPolicySha256', 'runnerServicePolicySha256', 'productionRunnerPolicySha256'}
                or type(policy['version']) is not int or policy['version'] not in (1, 2)
                or type(policy['generation']) is not str or not _HEX.fullmatch(policy['generation'])
                or type(policy['pgFencePolicySha256']) is not str or not _HEX.fullmatch(policy['pgFencePolicySha256'])
                or type(policy['ownerPublicKeySha256']) is not str or not _HEX.fullmatch(policy['ownerPublicKeySha256'])
                or type(policy['runnerPolicySha256']) is not str or not _HEX.fullmatch(policy['runnerPolicySha256'])
                or (policy['version'] == 1 and (type(policy['runnerServicePolicySha256']) is not str or not _HEX.fullmatch(policy['runnerServicePolicySha256'])))
                or (policy['version'] == 2 and policy['runnerServicePolicySha256'] is not None)
                or type(policy['productionRunnerPolicySha256']) is not str or not _HEX.fullmatch(policy['productionRunnerPolicySha256'])
                or type(policy['services']) is not list or not 0 <= len(policy['services']) <= 64
                or type(policy['containers']) is not list or not 0 <= len(policy['containers']) <= 64):
            _fail()
        if any(type(name) is not str or not _UNIT.fullmatch(name) for name in policy['services']):
            _fail()
        if any(name in _PROTECTED_UNITS or name.startswith('postgresql@') for name in policy['services']):
            _fail()
        if len(set(policy['services'])) != len(policy['services']):
            _fail()
        ids = set(); names = set()
        for item in policy['containers']:
            if (type(item) is not dict or set(item) != {'id', 'image', 'name'}
                    or type(item['id']) is not str or not _HEX.fullmatch(item['id'])
                    or type(item['image']) is not str or not re.fullmatch(r'sha256:[a-f0-9]{64}', item['image'])
                    or type(item['name']) is not str or not _NAME.fullmatch(item['name'])
                    or item['name'] in _PROTECTED_NAMES or item['id'] in ids or item['name'] in names):
                _fail()
            ids.add(item['id']); names.add(item['name'])
        if not policy['services'] and not policy['containers']:
            _fail()
        return policy, hashlib.sha256(data).hexdigest()
    except (OSError, ValueError, UnicodeError, TypeError):
        _fail()
    finally:
        for fd in reversed(opened):
            os.close(fd)


def _binary(path):
    # Policy and operator identities assume the trusted host owns /usr; reject
    # a writable executable or symlink at the final path.
    item = os.lstat(path)
    if (not stat.S_ISREG(item.st_mode) or item.st_uid != 0 or item.st_gid != 0
            or item.st_mode & 0o6022 or not item.st_mode & 0o111):
        _fail()


def _run(binary, args, limit=262144):
    _binary(binary)
    result = subprocess.run([binary, *args], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env={'PATH': '/usr/bin:/bin', 'DOCKER_CONFIG': '/dev/null', 'LANG': 'C', 'LC_ALL': 'C'},
                            timeout=45, check=False)
    if result.returncode != 0 or len(result.stdout) > limit or len(result.stderr) > limit:
        _fail()
    return result.stdout


def _inspect(item):
    fmt = '{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}\t{{json .HostConfig.RestartPolicy.Name}}'
    raw = _run('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', '--config', '/dev/null',
                                   'container', 'inspect', '--format', fmt, item['id']], 4096)
    fields = raw.decode('ascii').rstrip('\n').split('\t')
    if len(fields) != 5:
        _fail()
    values = [json.loads(part) for part in fields]
    if (values[0] != item['id'] or values[1] != '/' + item['name'] or values[2] != item['image']
            or type(values[3]) is not bool or type(values[4]) is not str):
        _fail()
    return values[3], values[4]


def quarantine_reviewed_writers():
    """Mask approved units, disable container restart, then stop those writers.

    `generation` and SHA-256 of exact policy bytes must match the pre-provisioned
    root journal genesis. Quarantine deliberately leaves the journal PREPARING:
    this operation consumes a separate Owner approval but is not a fence and
    cannot authorize a production COMMIT or release. The host operator must
    separately account for independent writers, Docker/socket access and media.
    """
    if sys.platform != 'linux' or os.geteuid() != 0:
        _fail()
    policy, policy_digest = _policy()
    with journal.HostMaintenanceJournal() as store:
        records = store.snapshot()
        if (len(records) != 1 or records[0]['state'] != 'PREPARING'
                or records[0]['generation'] != policy['generation']
                or records[0]['evidence'] != policy_digest):
            _fail()
        # Check identities before any mutation. Never infer a container from a
        # name alone or follow a recreated container with the same name.
        for item in policy['containers']:
            _inspect(item)
        if _policy()[1] != policy_digest:
            _fail()
        # Approval is consumed durably before the first physical change.
        import host_quarantine_approval as approval
        approval.consume_host_approval('writers', policy['generation'], policy_digest, policy['pgFencePolicySha256'], policy['ownerPublicKeySha256'])
        if _policy()[1] != policy_digest or store.snapshot() != records:
            _fail()
        for name in policy['services']:
            _run('/usr/bin/systemctl', ['mask', '--now', name])
        for item in policy['containers']:
            _inspect(item)
            _run('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', '--config', '/dev/null',
                                     'container', 'update', '--restart=no', item['id']])
            _run('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', '--config', '/dev/null',
                                     'container', 'stop', '--time', '30', item['id']])
            running, restart = _inspect(item)
            if running or restart != 'no':
                _fail()
        if _policy()[1] != policy_digest or store.snapshot() != records:
            _fail()
        return {'format': 'reader-writer-quarantine/1', 'generation': policy['generation'], 'policySha256': policy_digest,
                'servicesMasked': len(policy['services']), 'containersStopped': len(policy['containers']),
                'persistentMaskRequested': True, 'restartDisabled': True,
                'allWritersAccounted': False, 'ownerApprovalVerified': True,
                'continuousFenceVerified': False, 'gateOpened': False, 'mayCommit': False,
                'mayRelease': False}
