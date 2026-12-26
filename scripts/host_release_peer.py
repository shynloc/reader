#!/usr/bin/python3 -I
"""Linux host-side peer identity bound to the kernel process lifetime.

This module is a building block for an independently controlled maintenance
channel. A matching peer is not Owner approval, an operation lease, a physical
fence, or authority to start/release a production migration. The trusted host
controller must provide the expected values from independently reviewed state,
not from a request or the peer. Nothing runs merely by importing this module.

Supported topology is deliberately narrow: host PID and user namespaces,
Docker container cgroup v1 or v2, and a kernel with pidfd support. A desktop
VM, rootless/user-namespaced Docker or unrecognised cgroup layout is rejected;
install and operate on the actual Linux Docker host, not a separate WSL VM.
"""
import errno
import os
import re
import select
import socket
import stat
import struct
import sys

_HEX64 = re.compile(r'^[0-9a-f]{64}$')
_MAX_PROC_BYTES = 65536


class HostPeerError(RuntimeError):
    pass


def _fail():
    raise HostPeerError('Host peer identity unavailable or changed.')


def _read(path):
    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        result = bytearray()
        while len(result) <= _MAX_PROC_BYTES:
            chunk = os.read(fd, min(8192, _MAX_PROC_BYTES + 1 - len(result)))
            if not chunk:
                return bytes(result)
            result.extend(chunk)
        _fail()
    finally:
        os.close(fd)


def _host_namespace():
    if sys.platform != 'linux' or os.geteuid() != 0 or not hasattr(os, 'pidfd_open'):
        _fail()
    # This must be the Docker host's initial PID and user namespaces. A container
    # can have its own PID 1, so the provisioner must additionally install this
    # code as a host service, outside Docker, with a trusted /proc mount.
    for namespace in ('pid', 'user'):
        a = os.stat('/proc/self/ns/' + namespace)
        b = os.stat('/proc/1/ns/' + namespace)
        if (a.st_dev, a.st_ino) != (b.st_dev, b.st_ino):
            _fail()
    for mapping in ('uid_map', 'gid_map'):
        if _read('/proc/self/' + mapping).split() != [b'0', b'0', b'4294967295']:
            _fail()
    st = os.stat('/proc')
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != 0:
        _fail()


def _start_ticks(pid):
    # /proc/pid/stat's comm field can contain whitespace and parentheses; only
    # the final closing parenthesis separates it from the numeric fields.
    raw = _read('/proc/%d/stat' % pid)
    close = raw.rfind(b')')
    if close < 1 or not raw.startswith(str(pid).encode('ascii') + b' ('):
        _fail()
    rest = raw[close + 1:].strip().split()
    if len(rest) < 20 or len(rest[0]) != 1 or not rest[19].isdigit():
        _fail()
    start = int(rest[19])
    if start <= 0 or rest[0] in (b'Z', b'X', b'x'):
        _fail()
    return start


def _belongs(pid, container_id):
    raw = _read('/proc/%d/cgroup' % pid)
    try:
        lines = raw.decode('ascii').splitlines()
    except UnicodeError:
        _fail()
    if not lines or len(lines) > 128:
        _fail()
    expected = ('docker-' + container_id + '.scope', container_id)
    matches = 0
    for line in lines:
        fields = line.split(':', 2)
        if len(fields) != 3 or not fields[0].isdigit() or not fields[2].startswith('/'):
            _fail()
        segments = fields[2].split('/')
        # A bare container ID is accepted only under a Docker cgroup parent.
        if segments[-1] == expected[0] or (segments[-1] == expected[1] and len(segments) > 2 and segments[-2] == 'docker'):
            matches += 1
    if matches < 1:
        _fail()


class HostPeer:
    """One connection's peer. Keep the pidfd and socket open for the operation.

    bind() does not read policy or make an authorization decision. check() must
    be called by the controller around every protocol transition; it cannot
    replace physical controls held continuously until post-COMMIT resolution.
    """
    def __init__(self, conn, container_id, uid, gid, expected_start_ticks):
        _host_namespace()
        if (not isinstance(conn, socket.socket) or conn.family != socket.AF_UNIX
                or not isinstance(container_id, str) or not _HEX64.fullmatch(container_id)
                or type(uid) is not int or type(gid) is not int or uid <= 0 or gid <= 0
                or type(expected_start_ticks) is not int or expected_start_ticks <= 0):
            _fail()
        raw = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i'))
        pid, actual_uid, actual_gid = struct.unpack('3i', raw)
        if pid <= 1 or (actual_uid, actual_gid) != (uid, gid):
            _fail()
        self._conn = conn
        self._pid = pid
        self._container = container_id
        self._start = expected_start_ticks
        self._pidfd = os.pidfd_open(pid, 0)
        try:
            self.check()
        except Exception:
            os.close(self._pidfd)
            self._pidfd = -1
            raise

    def check(self):
        if self._pidfd < 0 or self._conn.fileno() < 0:
            _fail()
        poll = select.poll()
        poll.register(self._pidfd, select.POLLIN | select.POLLHUP | select.POLLERR)
        if poll.poll(0):
            _fail()
        try:
            actual_pid, uid, gid = struct.unpack('3i', self._conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
            if actual_pid != self._pid or _start_ticks(self._pid) != self._start:
                _fail()
            _belongs(self._pid, self._container)
            if poll.poll(0):
                _fail()
        except (OSError, ValueError, ProcessLookupError):
            _fail()
        return {'hostPid': self._pid, 'startTicks': self._start,
                'uid': uid, 'gid': gid, 'containerId': self._container}

    def close(self):
        # Closing this object never releases any physical fence or resolves a
        # pending database COMMIT. Those actions belong to the host controller.
        if self._pidfd >= 0:
            os.close(self._pidfd)
            self._pidfd = -1
