#!/usr/bin/python3 -I
"""Bind a live host peer to a reviewed Docker runner/network observation.

An observation of container identity/IP is not a firewall, an Owner approval,
an ongoing fence, or permission to commit. Docker/host root is trusted. This
module is usable only on the actual Linux Docker host and does nothing on import.
"""
import hashlib
import ipaddress
import json
import os
import re
import stat
import subprocess

import host_release_peer as host_peer
import host_maintenance_journal as journal_module
import host_quarantine_approval as approval
import host_writer_quarantine as writer

_HEX = re.compile(r'^[a-f0-9]{64}$')
_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$')


class RunnerBindingError(RuntimeError):
    pass


def _fail():
    raise RunnerBindingError('Reviewed runner identity or network unavailable or changed.')


def _socket():
    s = os.lstat('/run/docker.sock')
    if (not stat.S_ISSOCK(s.st_mode) or s.st_uid != 0
            or os.path.realpath('/var/run/docker.sock') != '/run/docker.sock'):
        _fail()
    writer._binary('/usr/bin/docker')


def _exec(args):
    _socket()
    output = subprocess.run(['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', '--config', '/dev/null', *args],
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env={'PATH': '/usr/bin:/bin', 'DOCKER_CONFIG': '/dev/null', 'LANG': 'C', 'LC_ALL': 'C'},
                            timeout=10, check=False)
    if output.returncode != 0 or len(output.stdout) > 65536 or len(output.stderr) > 65536:
        _fail()
    return output.stdout.decode('utf8')


def _policy(value):
    keys = {'runnerId', 'runnerName', 'runnerImage', 'postgresId', 'networkId', 'networkName', 'runnerIPv4', 'hostUid', 'hostGid'}
    if type(value) is not dict or set(value) != keys:
        _fail()
    if any(type(value[k]) is not str or not _HEX.fullmatch(value[k]) for k in ('runnerId', 'postgresId', 'networkId')):
        _fail()
    if (value['runnerId'] == value['postgresId'] or type(value['runnerImage']) is not str
            or not re.fullmatch(r'sha256:[a-f0-9]{64}', value['runnerImage'])
            or any(type(value[k]) is not str or not _NAME.fullmatch(value[k]) for k in ('runnerName', 'networkName'))
            or type(value['hostUid']) is not int or type(value['hostGid']) is not int
            or value['hostUid'] <= 0 or value['hostGid'] <= 0 or type(value['runnerIPv4']) is not str):
        _fail()
    try:
        ip = ipaddress.IPv4Address(value['runnerIPv4'])
        if str(ip) != value['runnerIPv4'] or ip.is_unspecified or ip.is_loopback or ip.is_multicast or ip.is_link_local:
            _fail()
    except ValueError:
        _fail()
    return dict(value)


def _runner(policy):
    network = json.dumps(policy['networkName'])
    fmt = ('{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}\t{{json .State.Pid}}'
           '\t{{json .HostConfig.Privileged}}\t{{json .HostConfig.NetworkMode}}\t{{json .HostConfig.PidMode}}'
           '\t{{json .HostConfig.User}}\t{{json .HostConfig.ReadonlyRootfs}}'
           '\t{{with index .NetworkSettings.Networks ' + network + '}}{{json .NetworkID}}\t{{json .IPAddress}}{{else}}null\tnull{{end}}')
    parts = _exec(['container', 'inspect', '--format', fmt, policy['runnerId']]).rstrip('\n').split('\t')
    if len(parts) != 12:
        _fail()
    values = [json.loads(part) for part in parts]
    if (values[0] != policy['runnerId'] or values[1] != '/' + policy['runnerName'] or values[2] != policy['runnerImage']
            or values[3] is not True or type(values[4]) is not int or values[4] <= 1 or values[5] is not False
            or values[6] != policy['networkName'] or values[7] not in ('', 'private')
            or values[8] not in ('nextjs', '100:101') or values[9] is not True
            or values[10] != policy['networkId'] or values[11] != policy['runnerIPv4']):
        _fail()
    return values


def _network(policy):
    fmt = '{{json .Id}}\t{{json .Driver}}{{range $id, $entry := .Containers}}\t{{json $id}}\t{{json $entry.IPv4Address}}{{end}}'
    parts = _exec(['network', 'inspect', '--format', fmt, policy['networkId']]).rstrip('\n').split('\t')
    if len(parts) != 6:
        _fail()
    values = [json.loads(part) for part in parts]
    if values[0] != policy['networkId'] or values[1] != 'bridge':
        _fail()
    members = {values[i]: values[i + 1] for i in (2, 4)}
    if set(members) != {policy['runnerId'], policy['postgresId']}:
        _fail()
    address = members[policy['runnerId']]
    try:
        if type(address) is not str or str(ipaddress.IPv4Interface(address).ip) != policy['runnerIPv4']:
            _fail()
    except ValueError:
        _fail()
    return members


def _status(pid, policy):
    raw = host_peer._read('/proc/%d/status' % pid).decode('ascii')
    fields = {}
    for line in raw.splitlines():
        if ':' in line:
            key, value = line.split(':', 1)
            if key in fields:
                _fail()
            fields[key] = value.strip().split()
    if (fields.get('Uid') != [str(policy['hostUid'])] * 4
            or fields.get('Gid') != [str(policy['hostGid'])] * 4
            or fields.get('NoNewPrivs') != ['1']
            or fields.get('CapEff') != ['0000000000000000']
            or fields.get('CapPrm') != ['0000000000000000']):
        _fail()
    for kind in ('uid_map', 'gid_map'):
        if host_peer._read('/proc/%d/%s' % (pid, kind)).split() != [b'0', b'0', b'4294967295']:
            _fail()


class RunnerBinding:
    """Re-read the exact reviewed runner; caller cannot obtain gate authority."""
    def __init__(self, peer, reviewed_policy):
        if not isinstance(peer, host_peer.HostPeer):
            _fail()
        self.peer = peer; self.policy = _policy(reviewed_policy)
        self._reviewed = False; self._journal = None; self._writer_hash = None; self._runner_hash = None
        self.check()

    def check(self):
        try:
            if self._reviewed:
                writer_policy, writer_hash = writer._policy()
                raw = approval._read_file('runner-binding.json', 0o600, 4096)
                records = self._journal.snapshot()
                if (writer_hash != self._writer_hash or hashlib.sha256(raw).hexdigest() != self._runner_hash
                        or writer_policy['runnerPolicySha256'] != self._runner_hash
                        or not records or records[0]['state'] != 'PREPARING'
                        or records[0]['generation'] != writer_policy['generation'] or records[0]['evidence'] != writer_hash
                        or _policy(json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)) != self.policy):
                    _fail()
            first_peer = self.peer.check(); first = _runner(self.policy); first_network = _network(self.policy)
            if (first_peer['containerId'] != self.policy['runnerId'] or first_peer['hostPid'] != first[4]
                    or first_peer['uid'] != self.policy['hostUid'] or first_peer['gid'] != self.policy['hostGid']):
                _fail()
            _status(first[4], self.policy)
            second = _runner(self.policy); second_network = _network(self.policy); last_peer = self.peer.check()
            if first != second or first_network != second_network or first_peer != last_peer:
                _fail()
            return {'containerId': self.policy['runnerId'], 'hostPid': first[4], 'networkId': self.policy['networkId'],
                    'runnerIPv4': self.policy['runnerIPv4'], 'observed': True,
                    'continuousFenceVerified': False, 'gateOpened': False, 'mayCommit': False}
        except Exception:
            raise RunnerBindingError('Reviewed runner identity or network unavailable or changed.') from None


def open_reviewed_runner_binding(peer, maintenance_journal):
    """Bind a peer to root policy anchored by the held host maintenance journal.

    The caller must hold the exclusive host journal and separately authenticate
    Owner approvals. This checks the policy's exact bytes and genesis only; it
    cannot grant authority or claim continuous enforcement.
    """
    if not isinstance(maintenance_journal, journal_module.HostMaintenanceJournal):
        _fail()
    writer_policy, writer_hash = writer._policy()
    raw = approval._read_file('runner-binding.json', 0o600, 4096)
    digest = hashlib.sha256(raw).hexdigest()
    records = maintenance_journal.snapshot()
    if (writer_policy['runnerPolicySha256'] != digest or not records or records[0]['state'] != 'PREPARING'
            or records[0]['generation'] != writer_policy['generation'] or records[0]['evidence'] != writer_hash):
        _fail()
    parsed = json.loads(raw.decode('utf8'), object_pairs_hook=writer._unique)
    binding = RunnerBinding(peer, _policy(parsed))
    binding._journal = maintenance_journal; binding._writer_hash = writer_hash; binding._runner_hash = digest
    binding._reviewed = True; binding.check()
    return binding
