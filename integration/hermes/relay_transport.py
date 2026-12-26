"""Client for the opt-in fixed-destination Unix egress relay.

No socket is opened on import. The caller must supply a trusted relay path and
its owner UID; this alone does not create or attest a sandbox.
"""
from __future__ import annotations
import base64
import json
import os
from pathlib import Path
import socket
import stat
import struct

MAX_FRAME = 2_800_000
MAX_BODY = 1_500_000


def _exact(sock, size):
    data = bytearray()
    while len(data) < size:
        chunk = sock.recv(min(65536, size - len(data)))
        if not chunk:
            raise RuntimeError('relay_truncated_response')
        data.extend(chunk)
    return bytes(data)


def request(socket_path, owner_uid, service, method, path, headers, body=None, timeout=20):
    candidate = Path(socket_path)
    if not candidate.is_absolute() or str(candidate.parent.resolve(strict=True)) != str(candidate.parent):
        raise RuntimeError('relay_path_invalid')
    info = candidate.stat(follow_symlinks=False)
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != owner_uid or info.st_mode & 0o007:
        raise RuntimeError('relay_identity_invalid')
    if body is not None and (not isinstance(body, bytes) or len(body) > MAX_BODY):
        raise RuntimeError('relay_request_invalid')
    message = json.dumps({'service': service, 'method': method, 'path': path, 'headers': headers,
                          'body': None if body is None else base64.b64encode(body).decode('ascii')},
                         ensure_ascii=True, separators=(',', ':')).encode('ascii')
    if len(message) > MAX_FRAME:
        raise RuntimeError('relay_request_invalid')
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(timeout)
        conn.connect(str(candidate))
        # Authenticate the process that accepted the socket, not just its path.
        if not hasattr(socket, 'SO_PEERCRED'):
            raise RuntimeError('relay_identity_unavailable')
        _pid, actual_uid, _gid = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
        if actual_uid != owner_uid:
            raise RuntimeError('relay_identity_invalid')
        conn.sendall(struct.pack('!I', len(message)) + message)
        length = struct.unpack('!I', _exact(conn, 4))[0]
        if not 1 <= length <= MAX_FRAME:
            raise RuntimeError('relay_response_invalid')
        payload = json.loads(_exact(conn, length))
    if not isinstance(payload, dict) or set(payload) != {'status', 'contentType', 'body'} or not isinstance(payload['status'], int):
        raise RuntimeError('relay_request_failed')
    return payload['status'], payload['contentType'], base64.b64decode(payload['body'], validate=True)
