"""Authenticated client for a host-owned Reader sandbox monitor.

The monitor must be independently provisioned, enforce and continuously hold
all isolation conditions, and authenticate each caller against the host's
actual systemd unit and cgroup. This client never treats its own observations,
environment variables or a sandbox-supplied callback as a capability.
"""
from __future__ import annotations
import json
import os
from pathlib import Path
import re
import secrets
import socket
import stat
import struct

SOCKET = Path('/run/reader/sandbox-attestation.sock')
MAX_FRAME = 8192
CAP = re.compile(r'[a-f0-9]{64}\Z')


class SandboxUnavailable(RuntimeError):
    pass


def _exact(conn, count):
    data = bytearray()
    while len(data) < count:
        part = conn.recv(count - len(data))
        if not part:
            raise SandboxUnavailable('monitor_unavailable')
        data.extend(part)
    return bytes(data)


class TrustedSandbox:
    def __init__(self, request):
        if os.name != 'posix' or not hasattr(socket, 'SO_PEERCRED') or os.geteuid() == 0:
            raise SandboxUnavailable('monitor_unavailable')
        try:
            parent = SOCKET.parent.stat(follow_symlinks=False)
            info = SOCKET.stat(follow_symlinks=False)
            if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_mode & 0o022:
                raise SandboxUnavailable('monitor_path_untrusted')
            if not stat.S_ISSOCK(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o007:
                raise SandboxUnavailable('monitor_path_untrusted')
            self.connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self.connection.settimeout(180)
            self.connection.connect(str(SOCKET))
            pid, uid, _gid = struct.unpack('3i', self.connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
            if uid != 0 or pid <= 0:
                raise SandboxUnavailable('monitor_peer_untrusted')
            self.identity = {key: request[key] for key in ('role', 'jobId', 'runId')}
            response = self._exchange('acquire')
            capability = response.get('capability')
            if not response.get('allowed') is True or not isinstance(capability, str) or not CAP.fullmatch(capability):
                raise SandboxUnavailable('sandbox_unavailable')
            self.capability = capability
        except Exception:
            if hasattr(self, 'connection'):
                self.connection.close()
            raise SandboxUnavailable('sandbox_unavailable')

    def _exchange(self, operation):
        nonce = secrets.token_hex(32)
        body = {'protocol': 'reader-hermes-sandbox/1', 'operation': operation, 'nonce': nonce, **self.identity}
        if operation == 'quiescent':
            body['capability'] = self.capability
        encoded = json.dumps(body, ensure_ascii=True, separators=(',', ':')).encode('ascii')
        if len(encoded) > MAX_FRAME:
            raise SandboxUnavailable('monitor_request_invalid')
        self.connection.sendall(struct.pack('!I', len(encoded)) + encoded)
        size = struct.unpack('!I', _exact(self.connection, 4))[0]
        if not 1 <= size <= MAX_FRAME:
            raise SandboxUnavailable('monitor_response_invalid')
        result = json.loads(_exact(self.connection, size))
        expected = {'protocol', 'operation', 'nonce', 'role', 'jobId', 'runId', 'allowed', 'capability'}
        if not isinstance(result, dict) or set(result) != expected or result['protocol'] != body['protocol'] or result['operation'] != operation or result['nonce'] != nonce or any(result[key] != self.identity[key] for key in self.identity) or not isinstance(result['allowed'], bool):
            raise SandboxUnavailable('monitor_response_invalid')
        if operation == 'quiescent' and result['capability'] != self.capability:
            raise SandboxUnavailable('monitor_capability_changed')
        return result

    def assert_quiescent(self):
        try:
            return self._exchange('quiescent')['allowed'] is True
        except Exception:
            return False

    def close(self):
        self.connection.close()


def open_sandbox(request):
    return TrustedSandbox(request)
