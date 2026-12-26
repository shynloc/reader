#!/usr/bin/python3 -I
"""Owner-reviewed, limited nftables ingress quarantine; not a release gate.

The code is inert on import. A trusted root controller may explicitly call
install_reviewed_network_quarantine after provisioning the exact policy,
approval and private journal. The installed kernel table constrains only the
specified IPv4 destination and TCP port in the host network namespace. It
cannot cover Unix sockets, IPv6, alternate addresses/NAT, shared media, host
administrators, CAP_NET_ADMIN, or unreviewed namespaces. A reboot clears nft
state; durable intent prevents automatic reuse, not restart of other services.
"""
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import socket
import subprocess

import host_hba_backup as backup
import host_maintenance_journal as journal
import host_quarantine_approval as approval
import host_release_peer as peer
import host_writer_quarantine as writer

_HASH = re.compile(r'^[a-f0-9]{64}$')
_IFNAME = re.compile(r'^[A-Za-z0-9_.-]{1,15}$')
_TABLE = 'reader_wb_pg_quarantine'
_NFT = '/usr/sbin/nft'


class HostNetworkQuarantineError(RuntimeError):
    pass


def _fail():
    raise HostNetworkQuarantineError('Network quarantine unavailable or requires manual reconciliation.')


def _address(value):
    try:
        parsed = ipaddress.IPv4Address(value)
    except (ValueError, TypeError):
        _fail()
    if (type(value) is not str or str(parsed) != value or parsed.is_unspecified
            or parsed.is_loopback or parsed.is_multicast or parsed.is_link_local):
        _fail()
    return value


def _policy():
    raw = approval._read_file('network-fence.json', 0o600, 4096)
    value = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    keys = {'format', 'generation', 'postgresPolicySha256', 'postgresIPv4',
            'runnerIPv4', 'runnerIngressInterface', 'postgresPort', 'bootProtectedUnits', 'postgresUnit', 'containerRuntimeUnit'}
    if (type(value) is not dict or set(value) != keys
            or value['format'] != 'reader-host-network-fence-policy/1'
            or type(value['generation']) is not str or not _HASH.fullmatch(value['generation'])
            or type(value['postgresPolicySha256']) is not str or not _HASH.fullmatch(value['postgresPolicySha256'])
            or type(value['runnerIngressInterface']) is not str or not _IFNAME.fullmatch(value['runnerIngressInterface'])
            or type(value['postgresPort']) is not int or value['postgresPort'] != 5432
            or type(value['bootProtectedUnits']) is not list or not 1 <= len(value['bootProtectedUnits']) <= 64
            or any(type(name) is not str or not re.fullmatch(r'[A-Za-z0-9_.@:-]{1,180}\.service', name) for name in value['bootProtectedUnits'])
            or len(set(value['bootProtectedUnits'])) != len(value['bootProtectedUnits'])):
        _fail()
    _address(value['postgresIPv4']); _address(value['runnerIPv4'])
    if value['postgresIPv4'] == value['runnerIPv4']:
        _fail()
    for field in ('postgresUnit', 'containerRuntimeUnit'):
        if value[field] is not None and (type(value[field]) is not str or value[field] not in value['bootProtectedUnits']):
            _fail()
    if value['postgresUnit'] is None and value['containerRuntimeUnit'] is None:
        _fail()
    return value, hashlib.sha256(raw).hexdigest()


def _rules(policy):
    # All interpolated values have already been validated against strict token
    # grammars. No caller-provided nft program or shell interpolation is used.
    return (f'table inet {_TABLE} {{\n'
            ' chain forward_guard { type filter hook forward priority -200; policy accept;\n'
            f'  ip daddr {policy["postgresIPv4"]} tcp dport 5432 iifname "{policy["runnerIngressInterface"]}" ip saddr {policy["runnerIPv4"]} accept\n'
            f'  ip daddr {policy["postgresIPv4"]} tcp dport 5432 drop\n'
            ' }\n'
            ' chain output_guard { type filter hook output priority -200; policy accept;\n'
            f'  ip daddr {policy["postgresIPv4"]} tcp dport 5432 drop\n'
            ' }\n'
            '}\n').encode('ascii')


def _nft(args, data=None):
    writer._binary(_NFT)
    result = subprocess.run([_NFT, *args], input=data, stdin=subprocess.DEVNULL if data is None else None,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env={'PATH':'/usr/sbin:/usr/bin:/bin', 'LANG':'C', 'LC_ALL':'C'},
                            timeout=20, check=False)
    if result.returncode != 0 or len(result.stdout) > 262144 or len(result.stderr) > 262144:
        _fail()
    return result.stdout


class _NetworkJournal:
    """Pre-provisioned root-only durable state; never auto-cleared or reused."""
    def __init__(self):
        self.fds = []; self.links = []
        try:
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
            root = os.open('/', flags); self.fds.append(root); self.root = root
            self.root_id = backup._id(backup._dir(root)); parent = root
            for name in ('var', 'lib', 'reader-workbench', 'network-fence'):
                child = os.open(name, flags, dir_fd=parent); self.fds.append(child)
                ident = backup._id(backup._dir(child, name == 'network-fence'))
                self.links.append((parent, name, child, ident)); parent = child
            self.directory = parent; self.mount_id = backup._mount(parent)
            self.lock = os.open('.lock', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent)
            self.fds.append(self.lock); self.lock_id = backup._id(backup._file(self.lock, 0o600, True))
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB); self.check()
            if sorted(os.listdir(parent)) != ['.lock']:
                _fail()
        except Exception:
            self.close(); raise

    def check(self):
        if backup._id(backup._dir(self.root)) != self.root_id or backup._id(os.stat('/', follow_symlinks=False)) != self.root_id:
            _fail()
        for parent, name, child, ident in self.links:
            if (backup._id(backup._dir(child, name == 'network-fence')) != ident
                    or backup._id(os.stat(name, dir_fd=parent, follow_symlinks=False)) != ident):
                _fail()
        if (backup._mount(self.directory) != self.mount_id or backup._id(backup._file(self.lock, 0o600, True)) != self.lock_id
                or backup._id(os.stat('.lock', dir_fd=self.directory, follow_symlinks=False)) != self.lock_id):
            _fail()

    def write(self, name, value):
        if name not in ('intent.json', 'installed.json'):
            _fail()
        self.check(); body = (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        if len(body) > 4096:
            _fail()
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=self.directory)
        try:
            view = memoryview(body)
            while view:
                count = os.write(fd, view)
                if count <= 0: _fail()
                view = view[count:]
            backup._file(fd, 0o600); os.fsync(fd)
        finally:
            os.close(fd)
        os.fsync(self.directory); self.check()

    def close(self):
        for fd in reversed(self.fds):
            try: os.close(fd)
            except OSError: pass
        self.fds = []


def install_reviewed_network_quarantine():
    """Install the exact signed IPv4 filter in one nft transaction.

    The native kernel filter survives this process exiting but not reboot or a
    trusted administrator altering nft. No cleanup, retry or policy removal is
    automatic, and no success result grants a production capability.
    """
    peer._host_namespace(); backup._security_visibility()
    policy, policy_hash = _policy(); writer_policy, writer_hash = writer._policy()
    if (policy['generation'] != writer_policy['generation']
            or policy['postgresPolicySha256'] != writer_policy['pgFencePolicySha256']
            or not set(writer_policy['services']).issubset(policy['bootProtectedUnits'])
            or writer_policy['containers'] and policy['containerRuntimeUnit'] is None):
        _fail()
    with journal.HostMaintenanceJournal() as maintenance:
        genesis = maintenance.snapshot()
        if (len(genesis) != 1 or genesis[0]['state'] != 'PREPARING'
                or genesis[0]['generation'] != policy['generation'] or genesis[0]['evidence'] != writer_hash):
            _fail()
        state = _NetworkJournal()
        try:
            # The signed review's pgPolicySha256 field carries the exact network
            # policy digest for this distinct network-fence scope; the network
            # policy itself binds the reviewed PG policy and window generation.
            approval.consume_host_approval('network-fence', policy['generation'], writer_hash,
                                           policy_hash, writer_policy['ownerPublicKeySha256'])
            if _policy()[1] != policy_hash or writer._policy()[1] != writer_hash or maintenance.snapshot() != genesis:
                _fail()
            try:
                if socket.if_nametoindex(policy['runnerIngressInterface']) <= 0: _fail()
            except OSError:
                _fail()
            listing = json.loads(_nft(['-j', 'list', 'tables']).decode('utf8'))
            if type(listing) is not dict or type(listing.get('nftables')) is not list:
                _fail()
            if any(type(entry) is dict and type(entry.get('table')) is dict
                   and entry['table'].get('family') == 'inet' and entry['table'].get('name') == _TABLE
                   for entry in listing['nftables']):
                _fail()
            rules = _rules(policy); digest = hashlib.sha256(rules).hexdigest()
            state.write('intent.json', {'format':'reader-host-network-fence-intent/1', 'generation':policy['generation'],
                        'policySha256':policy_hash, 'writerPolicySha256':writer_hash, 'nftRulesSha256':digest,
                        'postgresIPv4':policy['postgresIPv4'], 'runnerIPv4':policy['runnerIPv4'],
                        'runnerIngressInterface':policy['runnerIngressInterface']})
            if _policy()[1] != policy_hash or writer._policy()[1] != writer_hash or maintenance.snapshot() != genesis:
                _fail()
            _nft(['-f', '-'], rules)
            state.write('installed.json', {'format':'reader-host-network-fence-installed/1', 'generation':policy['generation'],
                        'policySha256':policy_hash, 'nftRulesSha256':digest})
            return {'format':'reader-host-network-fence-result/1', 'generation':policy['generation'],
                    'policySha256':policy_hash, 'writerPolicySha256':writer_hash, 'kernelFilterInstalled':True,
                    'covered':'reviewed-ipv4-forward-and-output-only', 'physicalFenceVerified':False,
                    'mayCommit':False, 'mayRetry':False, 'mayRelease':False}
        finally:
            state.close()
