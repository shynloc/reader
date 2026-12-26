#!/usr/bin/env python3
"""Review and resolve a stopped Hermes role barrier; never reruns a workflow.

Run only as the trusted host operator after independently reconciling the
workbench, Reader and any external effects. `inspect` prints bounded evidence;
`release` requires the exact inspection digest and an explicit acknowledgement.
It archives, rather than deletes, the active barrier and leaves the original run
journal and scheduler reservation in place. It never changes platform records,
credentials, cron jobs or the result of the previous run.
"""
from __future__ import annotations
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys

import client as bridge
import sandbox_host_monitor as monitor
import sandbox_scheduler_launcher as launcher

ROLES = launcher.ROLES
HASH = re.compile(r'[a-f0-9]{64}\Z')


def fail():
    raise RuntimeError('recovery_unavailable')


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(',', ':')).encode('ascii')).hexdigest()


def bounded_file(directory, name, uid, max_size=65536):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > max_size or os.listxattr(fd):
            fail()
        chunks = []
        remaining = max_size + 1
        while remaining:
            part = os.read(fd, min(8192, remaining))
            if not part:
                break
            chunks.append(part)
            remaining -= len(part)
        raw = b''.join(chunks)
        after = os.fstat(fd)
        named = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if len(raw) > max_size or (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns) or (after.st_dev, after.st_ino) != (named.st_dev, named.st_ino):
            fail()
        return raw, info
    finally:
        os.close(fd)


def parse(raw):
    value = json.loads(raw, object_pairs_hook=monitor.pairs)
    if not isinstance(value, dict):
        fail()
    return value


def lock_file(directory, name, uid, create=False):
    try:
        fd = os.open(name, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory)
    except FileNotFoundError:
        if not create:
            raise
        try:
            fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
            os.fchown(fd, uid, -1)
            os.fchmod(fd, 0o600)
            os.fsync(fd)
            os.fsync(directory)
        except FileExistsError:
            fd = os.open(name, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory)
    try:
        info = os.fstat(fd)
        named = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or os.listxattr(fd) or (info.st_dev, info.st_ino) != (named.st_dev, named.st_ino):
            fail()
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except BaseException:
        os.close(fd)
        raise


def root_config(path):
    value = monitor.read_json(path)
    if not isinstance(value, dict) or set(value) != {'format', 'launcherPolicy', 'roles'} or value['format'] != 'reader-hermes-recovery-policy/1' or not isinstance(value['roles'], dict) or set(value['roles']) != set(ROLES):
        fail()
    launcher_policy = launcher.load_policy(value['launcherPolicy'])
    for role, entry in value['roles'].items():
        if not isinstance(entry, dict) or set(entry) != {'guestStateDir', 'sandboxUid'} or not isinstance(entry['guestStateDir'], str) or isinstance(entry['sandboxUid'], bool) or not isinstance(entry['sandboxUid'], int) or entry['sandboxUid'] <= 0:
            fail()
        launcher.private_dir(entry['guestStateDir'], entry['sandboxUid'])
        monitor_policy = monitor.read_json(launcher_policy['roles'][role]['monitorPolicy'])
        if monitor_policy.get('role') != role or monitor_policy.get('unit') != launcher_policy['roles'][role]['unit'] or monitor_policy.get('sandboxUid') != entry['sandboxUid'] or monitor_policy.get('jobId') != launcher_policy['roles'][role]['jobId']:
            fail()
    return value, launcher_policy


def absent_processes(uid, monitor_program, monitor_policy_path):
    """Reject surviving sandbox UID or per-run monitor, even outside the unit."""
    for entry in os.scandir('/proc'):
        if not entry.name.isdigit():
            continue
        try:
            base = Path(entry.path)
            lines = (base / 'status').read_text(encoding='ascii').splitlines()
            uid_line = next(line for line in lines if line.startswith('Uid:')).split()
            if len(uid_line) < 2:
                fail()
            if int(uid_line[1]) == uid:
                fail()
            args = (base / 'cmdline').read_bytes().split(b'\0')
            decoded = [part.decode('utf-8') for part in args if part]
            if monitor_program in decoded and monitor_policy_path in decoded:
                fail()
        except FileNotFoundError:
            continue
        except (PermissionError, UnicodeError, ValueError, StopIteration):
            fail()


def unit_stopped(unit, group):
    state = monitor.systemd(unit)
    if state['ActiveState'] not in ('inactive', 'failed') or state['MainPID'] not in ('', '0'):
        fail()
    if not isinstance(group, str) or not group.startswith('/system.slice/') or '..' in Path(group).parts:
        fail()
    cgroup = Path('/sys/fs/cgroup') / group.lstrip('/')
    try:
        events = dict(line.split(' ', 1) for line in (cgroup / 'cgroup.events').read_text(encoding='ascii').splitlines())
        if events.get('populated') != '0':
            fail()
    except FileNotFoundError:
        # An inactive systemd unit may have had its empty cgroup removed.
        if cgroup.exists():
            fail()
    return {'activeState': state['ActiveState'], 'mainPid': state['MainPID'] or '0'}


def snapshot(config, policy, role, root_dir, guest_dir, prebarrier_run=None):
    entry = config['roles'][role]
    spec = policy['roles'][role]
    monitor_policy = monitor.read_json(spec['monitorPolicy'])
    stopped = unit_stopped(spec['unit'], monitor_policy['controlGroup'])
    role_path = Path(policy['stateDir']) / role
    absent_processes(entry['sandboxUid'], policy['monitorProgram'], str(role_path / 'monitor-policy.json'))
    relay = monitor.relay_status(monitor_policy)
    if relay['active'] != 0:
        fail()
    active_info = None
    active_raw = None
    if prebarrier_run is None:
        active_raw, active_info = bounded_file(guest_dir, 'active-' + role + '.json', entry['sandboxUid'])
        active = parse(active_raw)
        if set(active) != {'version', 'role', 'jobId', 'runId'} or active['version'] != 1 or active['role'] != role or active['jobId'] != spec['jobId']:
            fail()
        run_id = bridge.identifier(active['runId'])
    else:
        try:
            os.stat('active-' + role + '.json', dir_fd=guest_dir, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            fail()
        if not re.fullmatch(r'[a-f0-9]{32}', prebarrier_run):
            fail()
        run_id = bridge.identifier(prebarrier_run)
    bridge.idempotency(run_id, role)
    if role == 'reader-digest':
        # After a relay restart the in-memory map is empty. Query the exact
        # durable reservation as well so it cannot appear as 'none'.
        targeted = monitor.relay_status(monitor_policy, run_id)
        if targeted['pid'] != relay['pid'] or targeted['active'] != 0:
            fail()
        relay = targeted
    suffix = hashlib.sha256(run_id.encode('utf-8')).hexdigest()
    journal_name = 'scheduled-' + role + '-' + suffix + '.json'
    journal_info = None
    journal_raw = None
    try:
        journal_raw, journal_info = bounded_file(guest_dir, journal_name, entry['sandboxUid'])
        journal = parse(journal_raw)
    except FileNotFoundError:
        if prebarrier_run is None:
            raise
        journal = None
    if journal is not None:
        phases = ('start_pending', 'started') if prebarrier_run is not None else ('started', 'executing', 'finish_pending', 'finished')
        if journal.get('version') != 1 or journal.get('role') != role or journal.get('jobId') != spec['jobId'] or journal.get('runId') != run_id or journal.get('phase') not in phases:
            fail()
    task_id = bridge.identifier(journal.get('taskId')) if journal and journal.get('phase') != 'start_pending' else None
    revision = bridge.bounded_integer(journal.get('revision'), 1, 2147483647, 'invalid_revision') if task_id else None
    ledger_name = 'execution-' + hashlib.sha256((role + ':' + run_id).encode('ascii')).hexdigest() + '.json'
    ledger_raw, ledger_info = bounded_file(root_dir, ledger_name, 0)
    ledger = parse(ledger_raw)
    if ledger != {'format': 'reader-hermes-launch/1', 'role': role, 'jobId': spec['jobId'], 'runId': run_id, 'phase': 'reserved'}:
        fail()
    # Root-created launcher files are archived only if the original monitor has
    # exited and their contents bind exactly to this scheduler run.
    artifacts = []
    for name in ('context.json', 'monitor-policy.json', 'sandbox-attestation.sock'):
        try:
            info = os.stat(name, dir_fd=root_dir, follow_symlinks=False)
        except FileNotFoundError:
            continue
        if info.st_uid != 0 or info.st_nlink != 1 or (name.endswith('.sock') and not stat.S_ISSOCK(info.st_mode)) or (not name.endswith('.sock') and not stat.S_ISREG(info.st_mode)):
            fail()
        if name == 'context.json':
            value = monitor.read_json(role_path / name, 8192)
            if value.get('role') != role or value.get('jobId') != spec['jobId'] or value.get('runId') != run_id:
                fail()
        if name == 'monitor-policy.json':
            value = monitor.read_json(role_path / name)
            if value.get('role') != role or value.get('jobId') != spec['jobId'] or value.get('runId') != run_id:
                fail()
        artifacts.append({'name': name, 'device': info.st_dev, 'inode': info.st_ino})
    return {
        'format': 'reader-hermes-recovery-inspection/1', 'role': role,
        'jobId': spec['jobId'], 'runId': run_id, 'unit': spec['unit'], 'unitState': stopped,
        'relayPid': relay['pid'], 'relayActive': relay['active'],
        'readerRelayState': relay['readerRuns'].get(run_id, 'none') if role == 'reader-digest' else 'not_applicable',
        'recoveryKind': 'prebarrier' if prebarrier_run is not None else 'active_barrier',
        'taskId': task_id, 'taskRevision': revision, 'journalPhase': journal.get('phase') if journal else 'absent',
        'hasPendingProgress': bool(journal and journal.get('progressPending')),
        'outcomeKnown': bool(journal and journal.get('outcomeKnown') is True),
        'activeSha256': hashlib.sha256(active_raw).hexdigest() if active_raw else None,
        'journalSha256': hashlib.sha256(journal_raw).hexdigest() if journal_raw else None,
        'launcherReservationSha256': hashlib.sha256(ledger_raw).hexdigest(),
        'activeDevice': active_info.st_dev if active_info else None, 'activeInode': active_info.st_ino if active_info else None,
        'journalDevice': journal_info.st_dev if journal_info else None, 'journalInode': journal_info.st_ino if journal_info else None,
        'reservationDevice': ledger_info.st_dev, 'reservationInode': ledger_info.st_ino,
        'artifacts': artifacts,
        'automaticRetry': False, 'externalEffectsVerified': False,
    }


def recover(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('inspect', 'release'))
    parser.add_argument('--policy', required=True)
    parser.add_argument('--role', choices=ROLES, required=True)
    parser.add_argument('--prebarrier-run-id', help='actual launcher execution ID, only when no guest role barrier was created')
    parser.add_argument('--review-sha256')
    parser.add_argument('--reason')
    parser.add_argument('--acknowledge-external-outcome', action='store_true')
    args = parser.parse_args(argv)
    if os.name != 'posix' or os.geteuid() != 0 or not hasattr(os, 'O_NOFOLLOW'):
        fail()
    if args.action == 'inspect' and (args.review_sha256 or args.reason or args.acknowledge_external_outcome):
        fail()
    if args.action == 'release' and (not HASH.fullmatch(args.review_sha256 or '') or not args.acknowledge_external_outcome or not isinstance(args.reason, str) or not args.reason.strip() or len(args.reason) > 500 or any(ord(c) < 32 for c in args.reason)):
        fail()
    config, policy = root_config(args.policy)
    role_dir_path = launcher.private_dir(str(Path(policy['stateDir']) / args.role))
    guest_dir_path = launcher.private_dir(config['roles'][args.role]['guestStateDir'], config['roles'][args.role]['sandboxUid'])
    root_dir = os.open(role_dir_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    guest_dir = os.open(guest_dir_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    root_lock = guest_lock = None
    try:
        root_lock = lock_file(root_dir, 'role.lock', 0)
        guest_lock = lock_file(guest_dir, 'lock-' + args.role, config['roles'][args.role]['sandboxUid'], create=args.prebarrier_run_id is not None)
        evidence = snapshot(config, policy, args.role, root_dir, guest_dir, args.prebarrier_run_id)
        review_hash = digest(evidence)
        if args.action == 'inspect':
            print(json.dumps({**evidence, 'reviewSha256': review_hash}, ensure_ascii=True, separators=(',', ':')))
            return 0
        if review_hash != args.review_sha256:
            fail()
        # The operator explicitly attests having examined the actual remote result.
        # This record does not claim that any external write was cancelled or that
        # the prior run was successful, and it never edits the workbench report.
        marker = 'recovery-' + hashlib.sha256((args.role + ':' + evidence['runId']).encode('ascii')).hexdigest() + '-' + review_hash[:16] + '.json'
        decision = {'format': 'reader-hermes-recovery-decision/1', 'inspection': evidence, 'reviewSha256': review_hash, 'reason': args.reason.strip(), 'remoteOutcomeReviewedByOperator': True, 'automaticRetry': False}
        try:
            launcher.write_once(root_dir, marker, decision)
        except FileExistsError:
            existing, _ = bounded_file(root_dir, marker, 0)
            if parse(existing) != decision:
                fail()
        for path, fd in ((role_dir_path, root_dir), (guest_dir_path, guest_dir)):
            current = path.stat(follow_symlinks=False)
            opened = os.fstat(fd)
            if (current.st_dev, current.st_ino) != (opened.st_dev, opened.st_ino):
                fail()
        # Archive stale root files first. A partial archive leaves the role-wide
        # barrier in place and requires a new inspection, not a silent restart.
        for artifact in evidence['artifacts']:
            current = os.stat(artifact['name'], dir_fd=root_dir, follow_symlinks=False)
            if (current.st_dev, current.st_ino) != (artifact['device'], artifact['inode']):
                fail()
            destination = 'recovered-' + review_hash[:16] + '-' + artifact['name']
            try:
                os.stat(destination, dir_fd=root_dir, follow_symlinks=False)
                fail()
            except FileNotFoundError:
                pass
            os.rename(artifact['name'], destination, src_dir_fd=root_dir, dst_dir_fd=root_dir)
            os.fsync(root_dir)
        active_name = 'active-' + args.role + '.json'
        if evidence['recoveryKind'] == 'active_barrier':
            archive = 'recovered-' + args.role + '-' + hashlib.sha256(evidence['runId'].encode('utf-8')).hexdigest() + '.json'
            # link+unlink prevents replacing an earlier archived barrier. If any step
            # is interrupted, leave both names/marker for manual reconciliation.
            os.link(active_name, archive, src_dir_fd=guest_dir, dst_dir_fd=guest_dir, follow_symlinks=False)
            original = os.stat(active_name, dir_fd=guest_dir, follow_symlinks=False)
            archived = os.stat(archive, dir_fd=guest_dir, follow_symlinks=False)
            if (original.st_dev, original.st_ino) != (evidence['activeDevice'], evidence['activeInode']) or (archived.st_dev, archived.st_ino) != (original.st_dev, original.st_ino) or original.st_nlink != 2:
                fail()
            os.fsync(guest_dir)
            os.unlink(active_name, dir_fd=guest_dir)
            os.fsync(guest_dir)
        else:
            try:
                os.stat(active_name, dir_fd=guest_dir, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                fail()
        print(json.dumps({'status': 'recovered_after_operator_review', 'recoveryKind': evidence['recoveryKind'], 'role': args.role, 'runId': evidence['runId'], 'reviewSha256': review_hash, 'priorResult': 'not_modified', 'automaticRetry': False}, separators=(',', ':')))
        return 0
    finally:
        if guest_lock is not None:
            os.close(guest_lock)
        if root_lock is not None:
            os.close(root_lock)
        os.close(guest_dir)
        os.close(root_dir)


if __name__ == '__main__':
    try:
        sys.exit(recover())
    except Exception:
        sys.stderr.write('hermes_recovery_unavailable\n')
        sys.exit(1)
