"""Read a fixed Linux host public pin; never grants a release capability.

The host, root-owned path, mount namespace and running code are trusted. This
module does not enroll keys, track replay, observe a fence or read private keys.
It is not a production gate or launcher and is not copied into the release image.
"""
import base64
import binascii
from dataclasses import dataclass
import hashlib
import json
import os
import stat
import sys


class OwnerPinError(RuntimeError):
    pass


@dataclass(frozen=True)
class OwnerPublicPin:
    public_key_spki_base64: str
    sha256: str


def _refuse():
    raise OwnerPinError('Owner public pin unavailable or unsafe.')


def _identity(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_uid, st.st_gid,
            st.st_nlink, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def _check_directory(fd):
    st = os.fstat(fd)
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid != 0 or st.st_gid != 0
            or st.st_mode & 0o7022 or st.st_mode & 0o500 != 0o500):
        _refuse()
    # Refuse all ACLs, security labels and other xattrs rather than assume their
    # access semantics. Unsupported/inaccessible xattrs also fail closed.
    if os.listxattr(fd):
        _refuse()
    return st


def _check_file(fd):
    st = os.fstat(fd)
    if (not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_gid != 0
            or st.st_nlink != 1 or st.st_mode & 0o7133 or not st.st_mode & 0o400
            or not 0 < st.st_size <= 1024):
        _refuse()
    if os.listxattr(fd):
        _refuse()
    return st


def _unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            _refuse()
        result[key] = value
    return result


def _parse(data):
    obj = json.loads(data.decode('utf-8'), object_pairs_hook=_unique_pairs)
    if (not isinstance(obj, dict)
            or set(obj) != {'format', 'publicKeySpkiBase64', 'sha256'}
            or obj['format'] != 'reader-owner-public-pin/1'
            or not isinstance(obj['publicKeySpkiBase64'], str)
            or not isinstance(obj['sha256'], str)):
        _refuse()
    encoded = obj['publicKeySpkiBase64']
    der = base64.b64decode(encoded, validate=True)
    # Canonical DER SubjectPublicKeyInfo for Ed25519 with a 32-byte public key.
    if (len(der) != 44 or der[:12] != bytes.fromhex('302a300506032b6570032100')
            or base64.b64encode(der).decode('ascii') != encoded
            or hashlib.sha256(der).hexdigest() != obj['sha256']):
        _refuse()
    return OwnerPublicPin(encoded, obj['sha256'])


def read_owner_pin():
    """Read only /etc/reader-workbench/owner-review-pin.json as root.

    No pathname, file descriptor, environment override, or callbacks are
    accepted. Root privileges and a trustworthy namespace/code are required;
    an attacker with root or mount control is outside this module's boundary.
    """
    if sys.platform != 'linux' or os.geteuid() != 0:
        _refuse()
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    opened = []
    try:
        root = os.open('/', flags)
        opened.append(root)
        root_stat = _check_directory(root)
        links = []
        parent = root
        for name in ('etc', 'reader-workbench'):
            child = os.open(name, flags, dir_fd=parent)
            opened.append(child)
            child_stat = _check_directory(child)
            links.append((parent, name, child, child_stat))
            parent = child
        pin = os.open('owner-review-pin.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
                      | os.O_NONBLOCK | os.O_NOCTTY,
                      dir_fd=parent)
        opened.append(pin)
        before = _check_file(pin)
        parts = bytearray()
        while len(parts) < before.st_size:
            chunk = os.read(pin, before.st_size - len(parts))
            if not chunk:
                _refuse()
            parts.extend(chunk)
        if os.read(pin, 1) or _identity(_check_file(pin)) != _identity(before):
            _refuse()
        result = _parse(bytes(parts))
        named = os.stat('owner-review-pin.json', dir_fd=parent, follow_symlinks=False)
        if _identity(named) != _identity(before):
            _refuse()
        for upper, name, child, initial in links:
            named = os.stat(name, dir_fd=upper, follow_symlinks=False)
            if (_identity(named) != _identity(initial)
                    or _identity(_check_directory(child)) != _identity(initial)):
                _refuse()
        named_root = os.stat('/', follow_symlinks=False)
        if (_identity(named_root) != _identity(root_stat)
                or _identity(_check_directory(root)) != _identity(root_stat)):
            _refuse()
        return result
    except (OSError, ValueError, TypeError, UnicodeError, RecursionError, binascii.Error, json.JSONDecodeError):
        _refuse()
    finally:
        for fd in reversed(opened):
            os.close(fd)
