#!/usr/bin/python3 -I
"""Bounded host-side status channel for a pinned container runner.

This is not a gate or a release-control server. It accepts an already accepted
AF_UNIX socket from trusted host code and a HostPeer (pidfd/SO_PEERCRED bound).
Only hello/status are supported. Every response explicitly refuses COMMIT and
release. It does not listen, grant authorization or change the host on import.
"""
import json
import re
import socket
import struct

import host_release_peer as peer_module
import host_docker_runner_binding as runner_module
import host_production_authority as production_native

_HASH = re.compile(r'^[a-f0-9]{64}$')
_LIMIT = 8192


class HostChannelError(RuntimeError):
    pass


def _fail():
    raise HostChannelError('Host control channel unavailable, invalid or unconfigured.')


def _unique(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            _fail()
        value[key] = item
    return value


def _read(sock, length):
    data = bytearray()
    while len(data) < length:
        piece = sock.recv(length - len(data))
        if not piece:
            _fail()
        data.extend(piece)
    return bytes(data)


class StatusChannel:
    """One peer-pinned connection; host policy pins come from trusted code."""
    def __init__(self, conn, peer, binding, profile_sha256, generation):
        if (not isinstance(conn, socket.socket) or conn.family != socket.AF_UNIX
                or not isinstance(peer, peer_module.HostPeer) or peer._conn is not conn
                or not isinstance(binding, runner_module.RunnerBinding) or binding.peer is not peer or binding._reviewed is not True
                or type(profile_sha256) is not str or not _HASH.fullmatch(profile_sha256)
                or type(generation) is not str or not _HASH.fullmatch(generation)):
            _fail()
        self.conn = conn; self.peer = peer; self.binding = binding; self.profile = profile_sha256; self.generation = generation
        self.sequence = 0; self.nonces = set(); self.closed = False
        self.conn.settimeout(5)
        self.binding.check()

    def serve_one(self):
        if self.closed:
            _fail()
        try:
            self.binding.check()
            size = struct.unpack('!I', _read(self.conn, 4))[0]
            if not 0 < size <= _LIMIT:
                _fail()
            request = json.loads(_read(self.conn, size).decode('utf8'), object_pairs_hook=_unique)
            keys = {'format', 'sequence', 'nonce', 'operation', 'profileSha256', 'generation'}
            if (type(request) is not dict or set(request) != keys or request['format'] != 'reader-host-control-request/1'
                    or type(request['sequence']) is not int or request['sequence'] != self.sequence + 1
                    or type(request['nonce']) is not str or not _HASH.fullmatch(request['nonce'])
                    or request['nonce'] in self.nonces or len(self.nonces) >= 4096
                    or request['profileSha256'] != self.profile or request['generation'] != self.generation
                    or request['operation'] != ('hello' if self.sequence == 0 else 'status')):
                _fail()
            self.binding.check(); self.sequence += 1; self.nonces.add(request['nonce'])
            response = {'format': 'reader-host-control-response/1', 'sequence': self.sequence,
                        'nonce': request['nonce'], 'profileSha256': self.profile, 'generation': self.generation,
                        'status': 'physical_fence_unconfigured', 'mayCommit': False, 'mayRelease': False}
            payload = json.dumps(response, sort_keys=True, separators=(',', ':')).encode('ascii')
            self.conn.sendall(struct.pack('!I', len(payload)) + payload)
            return response
        except Exception:
            self.closed = True
            raise HostChannelError('Host control channel unavailable, invalid or unconfigured.') from None

    def close(self):
        self.closed = True
        self.peer.close()
        self.conn.close()


class ProductionGateChannel(StatusChannel):
    """Serve only while the independent native fence capability remains valid.

    Peer identity and the exact reviewed policy are checked for every exchange.
    The caller must own the gate's lifecycle and stop the runner on disconnect;
    neither this channel nor a successful status response installs a fence,
    grants an operation lease or authorizes a database COMMIT. The current
    native gate refuses, so this channel cannot currently be constructed.
    """
    def __init__(self, conn, peer, binding, profile_sha256, generation, gate):
        production_native.assert_native_production_gate(gate)
        super().__init__(conn, peer, binding, profile_sha256, generation)
        self.gate = gate
        self.finished = False
        production_native.assert_native_production_gate(self.gate)

    def serve_one(self):
        if self.closed or self.finished:
            _fail()
        try:
            production_native.assert_native_production_gate(self.gate)
            self.binding.check()
            size = struct.unpack('!I', _read(self.conn, 4))[0]
            if not 0 < size <= _LIMIT:
                _fail()
            request = json.loads(_read(self.conn, size).decode('utf8'), object_pairs_hook=_unique)
            keys = {'format', 'sequence', 'nonce', 'operation', 'profileSha256', 'generation'}
            if (type(request) is not dict or set(request) != keys or request['format'] != 'reader-host-gate-request/1'
                    or type(request['sequence']) is not int or request['sequence'] != self.sequence + 1
                    or type(request['nonce']) is not str or not _HASH.fullmatch(request['nonce'])
                    or request['nonce'] in self.nonces or len(self.nonces) >= 4096
                    or request['profileSha256'] != self.profile or request['generation'] != self.generation
                    or (request['operation'] != 'hello' if self.sequence == 0 else request['operation'] not in ('status', 'finish'))):
                _fail()
            production_native.assert_native_production_gate(self.gate)
            self.binding.check()
            self.sequence += 1; self.nonces.add(request['nonce'])
            response = {'format': 'reader-host-gate-response/1', 'sequence': self.sequence,
                        'nonce': request['nonce'], 'profileSha256': self.profile, 'generation': self.generation,
                        'status': 'fence_held', 'mayCommit': False, 'mayRelease': False}
            payload = json.dumps(response, sort_keys=True, separators=(',', ':')).encode('ascii')
            self.conn.sendall(struct.pack('!I', len(payload)) + payload)
            production_native.assert_native_production_gate(self.gate)
            if request['operation'] == 'finish':
                self.finished = True
            return response
        except Exception:
            self.closed = True
            try:
                self.conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            raise HostChannelError('Host production control channel lost or unavailable.') from None
