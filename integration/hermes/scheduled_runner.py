#!/usr/bin/env python3
"""Opt-in Hermes scheduled-run supervisor. No adapter or schedule is installed.

The version-specific Hermes adapter is an independently supplied trusted program.
Its only runner contract is one bounded JSON request on stdin and one JSON result
on stdout. This supervisor does not claim to enforce Hermes tool configuration.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
try:
    import pwd
except ImportError:
    pwd = None
import re
import selectors
import signal
import stat
import subprocess
import sys
import time

import client as bridge
import runner as local
import relay_transport

MAX_REPLY = 65536
OUTPUT_KINDS = {'articles', 'topics', 'projects', 'variants', 'metrics', 'analyses', 'tasks'}
FINAL_STATES = {'completed', 'no_new_content', 'blocked', 'failed', 'unknown'}


def fail(code):
    raise local.RunnerError(code)


def durable_file(directory, name, state):
    """Replace private state after fsync, without following an existing link."""
    directory.verify()
    payload = json.dumps(state, ensure_ascii=True, sort_keys=True, separators=(',', ':')).encode('utf-8')
    if len(payload) > 65536:
        fail('journal_too_large')
    temporary = '.tmp-' + os.urandom(16).hex()
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory.fd)
    try:
        view = memoryview(payload)
        while view:
            count = os.write(fd, view)
            if count <= 0:
                fail('journal_write_failed')
            view = view[count:]
        os.fsync(fd)
    finally:
        os.close(fd)
    try:
        directory.verify()
        os.replace(temporary, name, src_dir_fd=directory.fd, dst_dir_fd=directory.fd)
        os.fsync(directory.fd)
        directory.verify()
    except BaseException:
        try:
            os.unlink(temporary, dir_fd=directory.fd)
        except OSError:
            pass
        raise


def load_journal(directory, name):
    directory.verify()
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory.fd)
    except FileNotFoundError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > 65536 or os.listxattr(fd):
            fail('unsafe_journal')
        payload = bytearray()
        while len(payload) <= 65536:
            part = os.read(fd, min(8192, 65537 - len(payload)))
            if not part:
                break
            payload.extend(part)
        value = json.loads(payload)
        if not isinstance(value, dict):
            fail('invalid_journal')
        return value
    except (ValueError, UnicodeError, OSError):
        fail('invalid_journal')
    finally:
        os.close(fd)


def adapter_handle(path, expected_hash):
    """Pin file bytes and a same-inode executable; parent paths must be trusted."""
    if not re.fullmatch(r'[0-9a-f]{64}', expected_hash or ''):
        fail('adapter_digest_required')
    candidate = Path(path)
    if not candidate.is_absolute() or str(candidate.resolve(strict=True)) != str(candidate):
        fail('unsafe_adapter')
    for ancestor in [candidate.parent, *candidate.parent.parents]:
        info = os.stat(ancestor, follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022:
            fail('unsafe_adapter_parent')
    fd = os.open(candidate, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022 or not info.st_mode & 0o111 or info.st_nlink != 1 or info.st_size > 16_000_000 or os.listxattr(fd):
            fail('unsafe_adapter')
        digest = hashlib.sha256()
        while True:
            block = os.read(fd, 65536)
            if not block:
                break
            digest.update(block)
        if digest.hexdigest() != expected_hash:
            fail('adapter_digest_mismatch')
        return fd
    except BaseException:
        os.close(fd)
        raise


def read_outcome(adapter, lock_fd, timeout, verify, request, workdir, heartbeat):
    """Hold role lock for entire child; discard stderr and bound stdout/time."""
    if pwd is None or os.name != 'posix':
        fail('adapter_posix_required')
    env = {'PATH': os.defpath, 'LANG': 'C.UTF-8', 'HOME': pwd.getpwuid(os.geteuid()).pw_dir}
    child = subprocess.Popen(['/proc/self/fd/' + str(adapter)], executable='/proc/self/fd/' + str(adapter), cwd=workdir,
                             env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             start_new_session=True, close_fds=True, pass_fds=(lock_fd, adapter))
    request_bytes = json.dumps(request, ensure_ascii=True, separators=(',', ':')).encode('utf-8')
    try:
        if len(request_bytes) > 64000:
            fail('adapter_request_too_large')
        os.set_blocking(child.stdin.fileno(), False)
        os.set_blocking(child.stdout.fileno(), False)
        selector = selectors.DefaultSelector()
        selector.register(child.stdin, selectors.EVENT_WRITE, 'input')
        selector.register(child.stdout, selectors.EVENT_READ, 'output')
        pending = memoryview(request_bytes)
        data = bytearray()
        deadline = time.monotonic() + timeout
        next_heartbeat = time.monotonic() + 60
        while selector.get_map():
            verify()
            if time.monotonic() >= next_heartbeat:
                heartbeat()
                next_heartbeat = time.monotonic() + 60
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                fail('adapter_timeout')
            for key, _ in selector.select(min(.25, remaining)):
                if key.data == 'input':
                    count = os.write(key.fd, pending[:8192])
                    if count <= 0:
                        fail('adapter_input_failed')
                    pending = pending[count:]
                    if not pending:
                        selector.unregister(key.fileobj)
                        child.stdin.close()
                else:
                    chunk = os.read(key.fd, min(8192, MAX_REPLY + 1 - len(data)))
                    if not chunk:
                        selector.unregister(key.fileobj)
                    else:
                        data.extend(chunk)
                        if len(data) > MAX_REPLY:
                            fail('adapter_reply_too_large')
        if child.wait(timeout=max(.001, deadline - time.monotonic())) != 0:
            fail('adapter_failed')
        verify()
        try:
            return json.loads(data)
        except (ValueError, UnicodeError):
            fail('invalid_adapter_reply')
    except BaseException:
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
        raise


def output_refs(client, response, role, run_id):
    if not isinstance(response, dict) or set(response) != {'protocol', 'role', 'runId', 'status', 'outputs'} or response['protocol'] != 'reader-hermes-adapter/1' or response['role'] != role or response['runId'] != run_id or response['status'] not in FINAL_STATES:
        fail('invalid_adapter_reply')
    outputs = response['outputs']
    if not isinstance(outputs, list) or len(outputs) > 20:
        fail('invalid_adapter_reply')
    result, seen = [], set()
    for output in outputs:
        if not isinstance(output, dict) or set(output) != {'kind', 'id', 'revision'} or output['kind'] not in OUTPUT_KINDS:
            fail('invalid_adapter_reply')
        key = (output['kind'], bridge.identifier(output['id']))
        expected = bridge.bounded_integer(output['revision'], 1, 2147483647, 'invalid_revision')
        if key in seen:
            fail('invalid_adapter_reply')
        seen.add(key)
        item = client.get(*key).get('item')
        if not isinstance(item, dict) or item.get('id') != key[1] or item.get('kind') != key[0] or item.get('revision') != expected:
            fail('output_revision_unconfirmed')
        result.append({'kind': key[0], 'id': key[1]})
    if response['status'] == 'completed' and not result:
        fail('completed_requires_output')
    if response['status'] == 'no_new_content' and result:
        fail('invalid_adapter_reply')
    return response['status'], result


def report_matches(item, role, expected, base_revision):
    data = item.get('data') if isinstance(item, dict) else None
    return (isinstance(data, dict) and item.get('kind') == 'tasks' and item.get('revision') == base_revision + 1
            and data.get('type') == 'agent-run' and data.get('role') == role
            and all(data.get(key) == value for key, value in expected.items()))


def reader_evidence(status):
    # Read directly from the authenticated host relay; model-produced IDs are
    # not evidence that a Reader write occurred. The gateway is not trusted to
    # supply this record to the supervisor.
    config = bridge.json_file(Path('/run/reader/config.json'), 16000)
    uid = bridge.bounded_integer(config.get('relayOwnerUid'), 0, 2147483647, 'invalid_relay_uid')
    code, _, data = relay_transport.request('/run/reader/relay.sock', uid, 'reader-evidence', 'GET', '/__reader/evidence', {}, None)
    if code != 200:
        fail('reader_evidence_unavailable')
    evidence = json.loads(data)
    if evidence == {'state': 'none'}:
        if status == 'completed':
            # A model's self-report and workbench references cannot prove
            # that the Reader digest workflow actually ran.
            fail('reader_evidence_missing')
        return ''
    if not isinstance(evidence, dict) or set(evidence) != {'state', 'id', 'status', 'digests'} or evidence['state'] != 'finished' or evidence['status'] not in ('ok', 'failed') or isinstance(evidence['id'], bool) or not isinstance(evidence['id'], int) or evidence['id'] <= 0 or not isinstance(evidence['digests'], list) or len(evidence['digests']) > 20:
        fail('reader_evidence_unconfirmed')
    if status in ('completed', 'no_new_content') and evidence['status'] != 'ok' or status == 'no_new_content' and evidence['digests']:
        fail('reader_evidence_conflict')
    labels = []
    for item in evidence['digests']:
        if not isinstance(item, dict) or set(item) != {'digestId', 'topicSlug', 'date'} or isinstance(item['digestId'], bool) or not isinstance(item['digestId'], int) or not 1 <= item['digestId'] <= 2147483647 or not isinstance(item['topicSlug'], str) or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', item['topicSlug']) or len(item['topicSlug']) > 80:
            fail('reader_evidence_invalid')
        bridge.business_date(item['date'])
        labels.append('#' + str(item['digestId']))
    return 'Reader 实际运行 #' + str(evidence['id']) + '，状态 ' + evidence['status'] + '；已确认日报：' + (', '.join(labels) if labels else '无') + '。'


def main(argv=None):
    parser = bridge.SafeParser(description=__doc__)
    parser.add_argument('--enable', action='store_true')
    parser.add_argument('--role', choices=bridge.ROLES)
    parser.add_argument('--job-id')
    parser.add_argument('--run-id')
    parser.add_argument('--state-dir')
    parser.add_argument('--config')
    parser.add_argument('--adapter')
    parser.add_argument('--adapter-sha256')
    parser.add_argument('--timeout', type=int, default=900)
    parser.add_argument('--next-run-at')
    args = parser.parse_args(argv)
    if not args.enable:
        print('{"status":"disabled","code":"workflow_disabled"}')
        return 0
    directory = lock_fd = adapter = None
    try:
        if not all((args.role, args.job_id, args.run_id, args.state_dir, args.config, args.adapter, args.adapter_sha256)):
            fail('required_configuration_missing')
        bridge.identifier(args.job_id)
        bridge.idempotency(args.run_id, args.role)
        bridge.bounded_integer(args.timeout, 1, 3600, 'invalid_timeout')
        if args.next_run_at:
            bridge.timestamp(args.next_run_at)
        workdir = local.check_workdir(str(Path(__file__).resolve().parent))
        directory = local.private_directory(args.state_dir)
        lock_fd = local.lock_role(directory, args.role)
        verify = lambda: local.verify_lock(directory, args.role, lock_fd)
        journal_name = 'scheduled-' + args.role + '-' + hashlib.sha256(args.run_id.encode()).hexdigest() + '.json'
        journal = load_journal(directory, journal_name)
        active_name = 'active-' + args.role + '.json'
        active = load_journal(directory, active_name)
        if active is not None and (active.get('runId') != args.run_id or active.get('jobId') != args.job_id or journal is None or journal.get('phase') in ('start_pending', 'started', 'executing')):
            fail('prior_execution_requires_reconciliation')
        base, token, timeout = bridge.load_config(args.config)
        client = bridge.WorkbenchClient(base, token, timeout)
        binding = hashlib.sha256((base + '\0' + token).encode('utf-8')).hexdigest()
        if journal is None or journal.get('phase') == 'started':
            adapter = adapter_handle(args.adapter, args.adapter_sha256)
        if journal is None:
            stamp = local.now()
            start = {'title': 'Hermes 定时工作流', 'status': 'running', 'captureMode': 'live', 'observedAt': stamp,
                     'startedAt': stamp, 'lastAttemptAt': stamp, 'trigger': 'hermes-cron:' + args.job_id, 'jobId': args.job_id,
                     'message': '工作流已启动，执行结果尚待确认。'}
            if args.next_run_at:
                start['nextRunAt'] = args.next_run_at
            journal = {'version': 1, 'role': args.role, 'jobId': args.job_id, 'runId': args.run_id, 'phase': 'start_pending', 'start': start, 'binding': binding, 'adapterHash': args.adapter_sha256}
            durable_file(directory, journal_name, journal)
        if journal.get('version') != 1 or journal.get('role') != args.role or journal.get('jobId') != args.job_id or journal.get('runId') != args.run_id or journal.get('binding') != binding or journal.get('adapterHash') != args.adapter_sha256:
            fail('journal_identity_mismatch')
        if journal['phase'] == 'start_pending':
            item = client.report(args.role, journal['start'], key=args.run_id)['item']
            if item.get('kind') != 'tasks' or item.get('data', {}).get('role') != args.role or item.get('data', {}).get('status') != 'running':
                fail('unexpected_start_receipt')
            journal.update(phase='started', taskId=bridge.identifier(item.get('id')), revision=bridge.bounded_integer(item.get('revision'), 1, 2147483647, 'invalid_revision'))
            durable_file(directory, journal_name, journal)
        if journal['phase'] == 'started':
            if adapter is None:
                adapter = adapter_handle(args.adapter, args.adapter_sha256)
            # Persist the role-wide barrier before execution. A crash leaves it
            # in place, so even a different run ID cannot silently start again.
            durable_file(directory, active_name, {'version': 1, 'role': args.role, 'jobId': args.job_id, 'runId': args.run_id})
            journal['phase'] = 'executing'
            durable_file(directory, journal_name, journal)
            try:
                prompt = (workdir / 'prompts' / (args.role + '.md')).read_text(encoding='utf-8')
                request = {'protocol': 'reader-hermes-adapter/1', 'role': args.role, 'jobId': args.job_id,
                           'runId': args.run_id, 'workdir': str(workdir), 'bridgeConfig': str(Path(args.config).absolute()),
                           'enabledToolsets': ['terminal', 'file', 'no_mcp'], 'reportPolicy': 'supervisor',
                           'prompt': '本轮上报由监督器统一处理：不要执行模板中创建或更新 agent-run 的 report 命令。请按适配器协议返回真实状态和工作台输出引用；其余所有限制照常遵守。\n\n' + prompt}
                def heartbeat():
                    stamp = local.now()
                    progress = {'title': 'Hermes 定时工作流', 'status': 'running', 'captureMode': 'live',
                                'observedAt': stamp, 'message': '监督器仍在等待执行器；尚不能确认产出或平台结果。'}
                    journal['progressPending'] = {'revision': journal['revision'], 'data': progress}
                    durable_file(directory, journal_name, journal)
                    try:
                        item = client.report(args.role, progress, record_id=journal['taskId'], revision=journal['revision'])['item']
                        if not report_matches(item, args.role, progress, journal['revision']):
                            fail('progress_report_unconfirmed')
                        journal['revision'] = item['revision']
                        del journal['progressPending']
                        durable_file(directory, journal_name, journal)
                    except Exception:
                        fail('progress_report_unconfirmed')
                reply = read_outcome(adapter, lock_fd, args.timeout, verify, request, str(workdir), heartbeat)
                status, outputs = output_refs(client, reply, args.role, args.run_id)
                outcome_known = status != 'unknown'
                summary = '执行器报告了关联记录，已核对当前修订；不证明记录由本轮创建或已发布。' if outputs else '执行器未返回工作台产出；状态为执行器报告。'
                if args.role == 'reader-digest':
                    evidence = reader_evidence(status)
                    if evidence:
                        summary += ' ' + evidence
            except (local.RunnerError, bridge.BridgeError, OSError, subprocess.SubprocessError, ValueError, RuntimeError, KeyError):
                if journal.get('progressPending'):
                    fail('progress_report_unconfirmed')
                status, outputs, summary = 'blocked', [], '执行器或产出核对受阻，结果可能未知；保持角色屏障并人工对账。'
                outcome_known = False
            stamp = local.now()
            finish = {'title': 'Hermes 定时工作流', 'status': status, 'captureMode': 'live', 'observedAt': stamp,
                      'finishedAt': stamp, 'message': summary, 'outputSummary': summary, 'outputs': outputs}
            journal.update(phase='finish_pending', finish=finish, outcomeKnown=outcome_known)
            durable_file(directory, journal_name, journal)
        elif journal['phase'] == 'executing':
            # Prior process may have sent external writes. Never infer success or replay.
            fail('execution_outcome_unknown')
        if journal['phase'] == 'finish_pending':
            verify()
            previous = client.get('tasks', journal['taskId']).get('item')
            if report_matches(previous, args.role, journal['finish'], journal['revision']):
                item = previous
            elif isinstance(previous, dict) and previous.get('revision') == journal['revision']:
                item = client.report(args.role, journal['finish'], record_id=journal['taskId'], revision=journal['revision'])['item']
            else:
                fail('finish_revision_conflict')
            if not report_matches(item, args.role, journal['finish'], journal['revision']):
                fail('finish_report_unconfirmed')
            journal['phase'] = 'finished'
            durable_file(directory, journal_name, journal)
        if journal['phase'] != 'finished':
            fail('invalid_journal_phase')
        active = load_journal(directory, active_name)
        if active is not None and journal.get('outcomeKnown') is True:
            if active.get('role') != args.role or active.get('jobId') != args.job_id or active.get('runId') != args.run_id:
                fail('role_barrier_mismatch')
            verify()
            os.unlink(active_name, dir_fd=directory.fd)
            os.fsync(directory.fd)
        code = 'report_saved' if journal.get('outcomeKnown') is True else 'report_saved_reconciliation_required'
        print(json.dumps({'status': journal['finish']['status'], 'code': code}, ensure_ascii=True))
        return 0 if journal['finish']['status'] in ('completed', 'no_new_content') and journal.get('outcomeKnown') is True else 1
    except (local.RunnerError, bridge.BridgeError) as error:
        print(json.dumps({'status': 'blocked', 'code': error.code}, ensure_ascii=True), file=sys.stderr)
        return 1
    except Exception:
        print('{"status":"blocked","code":"scheduled_runner_error"}', file=sys.stderr)
        return 1
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
        if directory is not None:
            directory.close()
        if adapter is not None:
            os.close(adapter)


if __name__ == '__main__':
    sys.exit(main())
