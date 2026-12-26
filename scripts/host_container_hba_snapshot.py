#!/usr/bin/python3 -I
"""Reviewed Docker PG HBA identity snapshot, never a mutation or a gate.

This is a read-only precursor for the separate-namespace Docker topology.
Docker/host root and the kernel are trusted. Filesystem labels and ACLs are
observed as metadata only: this module does not prove they can be preserved by
an atomic replacement. No HBA bytes or credentials are returned or logged.
"""
import hashlib
import ipaddress
import json
import os
import re
import select
import stat
import sys

import host_docker_runner_binding as docker
import host_maintenance_journal as journal
import host_quarantine_approval as approval
import host_release_peer as peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_IMAGE = re.compile(r'^sha256:[a-f0-9]{64}$')
_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$')
_NS = re.compile(r'^(?:pid|mnt):\[[0-9]+\]$')


class ContainerHbaSnapshotError(RuntimeError):
    pass


def _fail():
    raise ContainerHbaSnapshotError('Reviewed container HBA identity is unavailable or changed.')


def _policy():
    raw = approval._read_file('pg-container.json', 0o600, 8192)
    digest = hashlib.sha256(raw).hexdigest()
    value = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    keys = {'format', 'generation', 'containerId', 'imageId', 'volumeName', 'serverPid',
            'serverStartTicks', 'pidNamespace', 'mountNamespace', 'hbaSha256',
            'hbaUid', 'hbaGid', 'hbaMode', 'systemIdentifier', 'databaseOid', 'runnerIPv4'}
    if (type(value) is not dict or set(value) != keys or value['format'] != 'reader-container-pg-hba/1'
            or any(type(value[k]) is not str or not _HASH.fullmatch(value[k]) for k in ('generation', 'containerId', 'hbaSha256'))
            or type(value['imageId']) is not str or not _IMAGE.fullmatch(value['imageId'])
            or type(value['volumeName']) is not str or not _NAME.fullmatch(value['volumeName'])
            or type(value['serverPid']) is not int or value['serverPid'] <= 1
            or type(value['serverStartTicks']) is not str or not re.fullmatch(r'[1-9][0-9]*', value['serverStartTicks'])
            or type(value['systemIdentifier']) is not str or not re.fullmatch(r'[1-9][0-9]{0,19}', value['systemIdentifier'])
            or int(value['systemIdentifier']) > 18446744073709551615
            or type(value['databaseOid']) is not str or not re.fullmatch(r'[1-9][0-9]{0,9}', value['databaseOid'])
            or int(value['databaseOid']) > 4294967295
            or type(value['runnerIPv4']) is not str
            or any(type(value[k]) is not int or not 0 < value[k] < 2**32-1 for k in ('hbaUid', 'hbaGid'))
            or value['hbaMode'] != 0o600 or type(value['hbaMode']) is not int
            or any(type(value[k]) is not str or not _NS.fullmatch(value[k]) or not value[k].startswith(prefix + ':')
                   for k, prefix in (('pidNamespace', 'pid'), ('mountNamespace', 'mnt')))):
        _fail()
    try:
        address = ipaddress.IPv4Address(value['runnerIPv4'])
        if (str(address) != value['runnerIPv4'] or address.is_unspecified or address.is_loopback
                or address.is_multicast or address.is_link_local):
            _fail()
    except ValueError:
        _fail()
    parent, parent_hash = writer._policy()
    if parent['generation'] != value['generation'] or parent['pgFencePolicySha256'] != digest:
        _fail()
    with journal.HostMaintenanceJournal() as records:
        entries = records.snapshot()
        if (not entries or entries[0]['state'] != 'PREPARING' or entries[0]['generation'] != value['generation']
                or entries[0]['evidence'] != parent_hash):
            _fail()
    return value, digest, parent_hash


def _container(policy):
    fmt = ('{{json .Id}}\t{{json .Image}}\t{{json .State.Running}}\t{{json .State.Pid}}'
           '\t{{json .HostConfig.Privileged}}\t{{json .Mounts}}')
    parts = docker._exec(['container', 'inspect', '--format', fmt, policy['containerId']]).rstrip('\n').split('\t')
    if len(parts) != 6:
        _fail()
    container_id, image_id, running, pid, privileged, mounts = [json.loads(part) for part in parts]
    if (container_id != policy['containerId'] or image_id != policy['imageId'] or running is not True
            or pid != policy['serverPid'] or privileged is not False or type(mounts) is not list):
        _fail()
    data = [m for m in mounts if type(m) is dict and m.get('Destination') == '/var/lib/postgresql/data']
    if (len(data) != 1 or data[0].get('Type') != 'volume' or data[0].get('Name') != policy['volumeName']
            or data[0].get('RW') is not True):
        _fail()
    raw = docker._exec(['volume', 'inspect', '--format', '{{json .Mountpoint}}', policy['volumeName']]).strip()
    path = json.loads(raw)
    expected = '/var/lib/docker/volumes/' + policy['volumeName'] + '/_data'
    if type(path) is not str or path != expected or data[0].get('Source') != path or os.path.realpath(path) != path:
        _fail()
    return path


def _stamp(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid, st.st_nlink,
            st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def inspect_reviewed_container_hba():
    """Snapshot fixed reviewed identities, without granting HBA control.

    Requires a root-provisioned pg-container.json whose digest is bound by the
    existing maintenance journal and writer policy. Snapshotting is not Owner
    action approval; mutation still requires a separate signature and journal.
    """
    if sys.platform != 'linux' or os.geteuid() != 0:
        _fail()
    peer._host_namespace()
    policy, policy_hash, writer_hash = _policy()
    pid, pidfd, directory, hba = policy['serverPid'], None, None, None
    try:
        path = _container(policy)
        pidfd = os.pidfd_open(pid, 0)
        poll = select.poll(); poll.register(pidfd, select.POLLIN | select.POLLHUP | select.POLLERR)
        def process_unchanged():
            if (poll.poll(0) or str(peer._start_ticks(pid)) != policy['serverStartTicks']
                    or os.readlink('/proc/%d/ns/pid' % pid) != policy['pidNamespace']
                    or os.readlink('/proc/%d/ns/mnt' % pid) != policy['mountNamespace']):
                _fail()
        process_unchanged()
        directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        hba = os.open('pg_hba.conf', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=directory)
        before = os.fstat(hba)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != policy['hbaUid'] or before.st_gid != policy['hbaGid']
                or stat.S_IMODE(before.st_mode) != policy['hbaMode'] or before.st_nlink != 1
                or not 0 < before.st_size <= 131072):
            _fail()
        linked = os.stat('pg_hba.conf', dir_fd=directory, follow_symlinks=False)
        inner = os.stat('/proc/%d/root/var/lib/postgresql/data/pg_hba.conf' % pid)
        if _stamp(linked) != _stamp(before) or _stamp(inner) != _stamp(before):
            _fail()
        digest = hashlib.sha256(); remaining = before.st_size
        while remaining:
            part = os.read(hba, min(65536, remaining))
            if not part:
                _fail()
            digest.update(part); remaining -= len(part)
        if os.read(hba, 1) or digest.hexdigest() != policy['hbaSha256']:
            _fail()
        # Include names only. A future writer must preserve values and prove its
        # SELinux/ACL behaviour before installation; this code does neither.
        xattrs = sorted(os.listxattr(hba))
        if (_stamp(os.fstat(hba)) != _stamp(before)
                or _stamp(os.stat('pg_hba.conf', dir_fd=directory, follow_symlinks=False)) != _stamp(before)
                or _stamp(os.stat('/proc/%d/root/var/lib/postgresql/data/pg_hba.conf' % pid)) != _stamp(before)
                or _container(policy) != path or _policy() != (policy, policy_hash, writer_hash)):
            _fail()
        process_unchanged()
        return {'format':'reader-container-pg-hba-snapshot/1', 'generation':policy['generation'],
                'policySha256':policy_hash, 'writerPolicySha256':writer_hash,
                'containerId':policy['containerId'], 'imageId':policy['imageId'], 'volumeName':policy['volumeName'],
                'serverPid':pid, 'serverStartTicks':policy['serverStartTicks'],
                'device':str(before.st_dev), 'inode':str(before.st_ino), 'hbaSha256':policy['hbaSha256'],
                'hbaUid':before.st_uid, 'hbaGid':before.st_gid, 'hbaMode':stat.S_IMODE(before.st_mode),
                'xattrNames':xattrs, 'hbaMutated':False, 'fenceVerified':False, 'gateOpened':False, 'mayCommit':False}
    except Exception:
        raise ContainerHbaSnapshotError('Reviewed container HBA identity is unavailable or changed.') from None
    finally:
        for fd in (hba, directory, pidfd):
            if fd is not None:
                os.close(fd)
