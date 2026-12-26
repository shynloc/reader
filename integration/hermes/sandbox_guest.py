#!/usr/bin/env python3
"""Guest-side startup for a pre-provisioned Reader Hermes sandbox.

This entrypoint does not install units or create a sandbox. The version adapter
still refuses unless an independent trusted sandbox capability is implemented.
"""
from __future__ import annotations
import json
import os
from pathlib import Path
import signal
import socket
import stat
import subprocess
import sys
import time
import client as bridge


def main():
    parser = bridge.SafeParser(description=__doc__)
    parser.add_argument('--role', choices=bridge.ROLES, required=True)
    parser.add_argument('--config', required=True)
    parser.add_argument('--run-context', required=True)
    args = parser.parse_args()
    config_path = Path(args.config)
    if not config_path.is_absolute() or str(config_path.resolve(strict=True)) != str(config_path):
        return 1
    info = config_path.stat(follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_size > 16000:
        return 1
    with config_path.open('r', encoding='utf-8') as stream:
        value = json.load(stream)
    required = {'enabled', 'role', 'jobId', 'stateDir', 'bridgeConfig', 'relaySocket', 'relayOwnerUid', 'loopbackPort', 'adapter', 'adapterSha256', 'timeout'}
    if not isinstance(value, dict) or not required.issubset(value) or set(value) - (required | {'runId'}) or value['enabled'] is not True or value['role'] != args.role:
        return 1
    if os.name != 'posix' or os.geteuid() == 0:
        return 1
    bridge.identifier(value['jobId'])
    # The launcher supplies a fresh root-owned, read-only context per scheduler
    # execution. A static profile must never silently reuse a prior run ID.
    context_path = Path(args.run_context)
    if not context_path.is_absolute() or str(context_path.resolve(strict=True)) != str(context_path) or context_path.parent != Path('/run/reader'):
        return 1
    context_fd = os.open(context_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        context_stat = os.fstat(context_fd)
        if not stat.S_ISREG(context_stat.st_mode) or context_stat.st_uid != 0 or context_stat.st_mode & 0o022 or context_stat.st_nlink != 1 or context_stat.st_size > 8192:
            return 1
        context_bytes = os.read(context_fd, 8193)
        if len(context_bytes) > 8192:
            return 1
        context = json.loads(context_bytes)
    finally:
        os.close(context_fd)
    if not isinstance(context, dict) or not {'role', 'jobId', 'runId'}.issubset(context) or set(context) - {'role', 'jobId', 'runId', 'nextRunAt'} or context['role'] != args.role or context['jobId'] != value['jobId']:
        return 1
    if value.get('runId') is not None and value['runId'] != context['runId']:
        return 1
    bridge.idempotency(context['runId'], args.role)
    if context.get('nextRunAt') is not None:
        bridge.timestamp(context['nextRunAt'])
    bridge.bounded_integer(value['loopbackPort'], 1024, 65535, 'invalid_port')
    bridge.bounded_integer(value['relayOwnerUid'], 0, 2147483647, 'invalid_uid')
    bridge.bounded_integer(value['timeout'], 1, 3600, 'invalid_timeout')
    for field in ('stateDir', 'bridgeConfig', 'relaySocket', 'adapter'):
        if not isinstance(value[field], str) or not Path(value[field]).is_absolute():
            return 1
    workdir = Path(__file__).resolve().parent
    gateway = workdir / 'relay_loopback_gateway.py'
    runner = workdir / 'scheduled_runner.py'
    # The dedicated service/namespace is established by the trusted external
    # launcher. This check prevents accidental exposure outside loopback; it is
    # not an attestation of egress, filesystems or actual tool restrictions.
    proc = subprocess.Popen([sys.executable, str(gateway), '--enable', '--port', str(value['loopbackPort']),
                             '--relay-socket', value['relaySocket'], '--relay-owner-uid', str(value['relayOwnerUid'])],
                            cwd=workdir, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            start_new_session=True, close_fds=True)
    try:
        deadline = time.monotonic() + 10
        while True:
            if proc.poll() is not None or time.monotonic() >= deadline:
                return 1
            try:
                with socket.create_connection(('127.0.0.1', value['loopbackPort']), timeout=.2):
                    break
            except OSError:
                time.sleep(.1)
        command = [sys.executable, str(runner), '--enable', '--role', args.role, '--job-id', value['jobId'], '--run-id', context['runId'],
                   '--state-dir', value['stateDir'], '--config', value['bridgeConfig'], '--adapter', value['adapter'],
                   '--adapter-sha256', value['adapterSha256'], '--timeout', str(value['timeout'])]
        if context.get('nextRunAt') is not None:
            command.extend(['--next-run-at', context['nextRunAt']])
        return subprocess.run(command, cwd=workdir, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              close_fds=True, timeout=value['timeout'] + 120).returncode
    finally:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
