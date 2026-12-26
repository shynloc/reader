"""Hermes no-agent cron trigger; all privileged decisions remain on the host.

The role wrapper calls this without job or run identifiers. The root launcher
obtains those from the authenticated scheduler worker and its execution ledger.
"""
from __future__ import annotations
import json
import os
from pathlib import Path
import socket
import stat
import struct
import sys

SOCKET = Path('/run/reader-hermes/launcher.sock')
ROLES = ('reader-digest', 'content-ops', 'x-ops')


def exact(conn, length):
    result = bytearray()
    while len(result) < length:
        data = conn.recv(length - len(result))
        if not data:
            raise RuntimeError('launcher_unavailable')
        result.extend(data)
    return bytes(result)


def run(role):
    if role not in ROLES or os.name != 'posix' or not hasattr(socket, 'SO_PEERCRED'):
        return 1
    try:
        parent = SOCKET.parent.stat(follow_symlinks=False)
        info = SOCKET.stat(follow_symlinks=False)
        if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_mode & 0o022 or not stat.S_ISSOCK(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o007:
            return 1
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(3700)
            conn.connect(str(SOCKET))
            _pid, uid, _gid = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
            if uid != 0:
                return 1
            payload = json.dumps({'protocol': 'reader-hermes-trigger/1', 'role': role}, separators=(',', ':')).encode('ascii')
            conn.sendall(struct.pack('!I', len(payload)) + payload)
            length = struct.unpack('!I', exact(conn, 4))[0]
            if not 1 <= length <= 8192:
                return 1
            reply = json.loads(exact(conn, length))
            return 0 if reply == {'status': 'unit_complete'} else 1
    except Exception:
        return 1
