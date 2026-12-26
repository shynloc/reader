"""Synthetic chroot tests of the actual fixed-path window journal."""
import hashlib
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import host_window_journal as journal
import host_maintenance_journal as base

H = lambda value: value * 64


class WindowJournalTest(unittest.TestCase):
    def setUp(self):
        if sys.platform != 'linux' or os.geteuid() != 0:
            self.skipTest('requires Linux root chroot')
        self.temp = tempfile.TemporaryDirectory(prefix='reader-window-synthetic-', dir='/tmp')
        self.root = Path(self.temp.name)
        self.path = self.root / 'var/lib/reader-workbench/window-journal-v2'
        self.path.mkdir(parents=True, mode=0o700)
        lock = self.path / '.lock'; lock.write_bytes(b''); lock.chmod(0o600)
        begin = {'version': 2, 'sequence': 1, 'generation': H('a'), 'previous': H('0'),
                 'type': 'WINDOW_BEGIN', 'data': {'source': H('b'), 'target': H('c')}}
        first = self.path / '00000001.json'; first.write_bytes(base._encoded(begin)); first.chmod(0o600)
        self.prepare = {'kind': 'prepare', 'operationId': H('1'), 'approvalNonce': H('2'),
                        'source': H('b'), 'target': H('c'), 'image': H('d'), 'runner': H('e'),
                        'backend': H('f'), 'plan': H('3'), 'before': H('4'), 'after': H('5')}
        self.apply = {**self.prepare, 'kind': 'apply', 'operationId': H('6'),
                      'approvalNonce': H('7'), 'before': H('5'), 'after': H('8')}

    def tearDown(self):
        if hasattr(self, 'temp'): self.temp.cleanup()

    def child(self, fn):
        read, write = os.pipe(); pid = os.fork()
        if pid == 0:
            os.close(read)
            try:
                os.chroot(self.root); os.chdir('/')
                result = {'ok': True, 'value': fn()}
            except Exception as error:
                result = {'ok': False, 'type': type(error).__name__}
            os.write(write, json.dumps(result).encode()); os._exit(0)
        os.close(write); data = b''
        while True:
            part = os.read(read, 65536)
            if not part: break
            data += part
        os.close(read); _, status = os.waitpid(pid, 0)
        code = os.waitstatus_to_exitcode(status)
        return {'killed': code} if code else json.loads(data)

    def record(self, kind, data):
        def action():
            with journal.HostWindowJournal() as store: return store.record(kind, data)
        return self.child(action)

    def state(self):
        def action():
            with journal.HostWindowJournal() as store: return store.state()
        return self.child(action)

    def good(self, kind, data):
        result = self.record(kind, data)
        self.assertTrue(result['ok'], result)
        self.assertFalse(result['value']['mayCommit'])
        self.assertFalse(result['value']['mayRelease'])

    def denied(self, kind, data):
        self.assertEqual(self.record(kind, data), {'ok': False, 'type': 'WindowJournalError'})

    def fence(self):
        self.good('FENCE_RECORDED', {'evidenceDigest': H('9')})

    def pending(self, op):
        self.good('OP_INTENT', op)
        self.good('RUNNER_PENDING_LINKED', {'operationId': op['operationId'],
                  'descriptorDigest': hashlib.sha256(base._encoded(op)).hexdigest(),
                  'leaseDigest': H('a'), 'pendingDigest': H('b')})
        self.good('HOST_PENDING_RECORDED', {'operationId': op['operationId'],
                                           'leaseDigest': H('a'), 'pendingDigest': H('b')})

    def terminal(self, op):
        self.good('OUTCOME_LINKED', {'operationId': op['operationId'],
                                    'pendingDigest': H('b'), 'terminalDigest': H('c')})

    def report(self, op, terminal=None, outcome=None):
        return {'generation': H('a'), 'operation': op, 'lease': H('a'), 'pending': H('b'),
                'terminal': terminal, 'outcome': outcome, 'reconcileId': None}

    def test_prepare_then_apply_linked_without_authority(self):
        self.fence(); self.pending(self.prepare); self.terminal(self.prepare)
        self.pending(self.apply); self.terminal(self.apply)
        state = self.state()['value']
        self.assertEqual([op['operation']['kind'] for op in state['operations']], ['prepare', 'apply'])
        prepare_report = self.report(self.prepare, H('c'), 'reported_confirmed')
        apply_report = self.report(self.apply, H('c'), 'reported_confirmed')
        result = journal.compare_report(state, [prepare_report, apply_report])
        self.assertEqual(result['state'], 'REVIEW_REQUIRED')
        self.assertEqual(journal.compare_report(state, [prepare_report])['state'], 'INCOMPLETE')
        self.assertEqual(journal.compare_report(state, [{**prepare_report, 'pending': H('f')}, apply_report])['state'], 'CONFLICT')
        self.assertFalse(result['runnerReportAuthenticated'])
        self.assertFalse(result['fenceVerified']); self.assertFalse(result['mayCommit']); self.assertFalse(result['mayRelease'])

    def test_missing_conflicting_and_one_sided_terminal_are_held(self):
        self.fence(); self.pending(self.prepare)
        state = self.state()['value']
        self.assertEqual(journal.compare_report(state, None)['state'], 'INCOMPLETE')
        self.assertEqual(journal.compare_report(state, [self.report(self.prepare)])['state'], 'RECONCILIATION_REQUIRED')
        self.assertEqual(journal.compare_report(state, [self.report(self.prepare, H('c'), 'reported_confirmed')])['state'], 'RECONCILIATION_REQUIRED')
        self.assertEqual(journal.compare_report(state, [{**self.report(self.prepare), 'pending': H('f')}])['state'], 'CONFLICT')
        self.assertEqual(journal.compare_report(state, [self.report({**self.prepare, 'backend': H('0')})])['state'], 'CONFLICT')
        self.assertEqual(journal.compare_report(state, [self.report(self.prepare), self.report(self.apply)])['state'], 'CONFLICT')
        self.terminal(self.prepare)
        state = self.state()['value']
        self.assertEqual(journal.compare_report(state, [self.report(self.prepare)])['state'], 'RECONCILIATION_REQUIRED')
        self.assertEqual(journal.compare_report(state, [self.report(self.prepare, H('d'), 'reported_confirmed')])['state'], 'CONFLICT')

    def test_operation_order_replay_and_checkpoint_binding(self):
        self.fence(); self.denied('OP_INTENT', self.apply)
        self.pending(self.prepare); self.terminal(self.prepare)
        self.denied('OP_INTENT', {**self.apply, 'before': H('4')})
        self.denied('OP_INTENT', {**self.apply, 'operationId': self.prepare['operationId']})
        self.denied('OP_INTENT', {**self.apply, 'approvalNonce': self.prepare['approvalNonce']})
        self.denied('RELEASE_RECORDED', {})
        self.good('OP_INTENT', self.apply)
        self.denied('OP_INTENT', self.apply)

    def test_ambiguous_equal_checkpoints_and_not_applied_hold(self):
        self.fence(); op = {**self.prepare, 'after': self.prepare['before']}; self.pending(op)
        self.good('RECONCILIATION_REQUIRED', {'operationId': op['operationId']})
        rec = {'operationId': op['operationId'], 'reconcileId': H('d'), 'receiptDigest': H('e'),
               'leaseDigest': H('a'), 'pendingDigest': H('b'), 'outcome': 'applied'}
        self.denied('RECONCILE_LINKED', rec)
        self.denied('RECONCILE_LINKED', {**rec, 'outcome': 'not_applied'})
        self.good('RECONCILE_LINKED', {**rec, 'outcome': 'diverged'})
        self.denied('OP_INTENT', self.apply)

    def test_not_applied_never_retries(self):
        self.fence(); self.pending(self.prepare)
        self.good('RECONCILIATION_REQUIRED', {'operationId': self.prepare['operationId']})
        self.good('RECONCILE_LINKED', {'operationId': self.prepare['operationId'], 'reconcileId': H('d'),
                                       'receiptDigest': H('e'), 'leaseDigest': H('a'), 'pendingDigest': H('b'),
                                       'outcome': 'not_applied'})
        self.denied('OP_INTENT', self.apply)
        self.assertEqual(self.state()['value']['operations'][0]['stage'], 'held')

    def test_missing_host_pending_cannot_be_reconciled_as_applied(self):
        self.fence(); self.good('OP_INTENT', self.prepare)
        self.good('RUNNER_PENDING_LINKED', {'operationId': self.prepare['operationId'],
                  'descriptorDigest': hashlib.sha256(base._encoded(self.prepare)).hexdigest(),
                  'leaseDigest': H('a'), 'pendingDigest': H('b')})
        self.good('RECONCILIATION_REQUIRED', {'operationId': self.prepare['operationId']})
        rec = {'operationId': self.prepare['operationId'], 'reconcileId': H('d'), 'receiptDigest': H('e'),
               'leaseDigest': H('a'), 'pendingDigest': H('b'), 'outcome': 'applied'}
        self.denied('RECONCILE_LINKED', rec)
        self.denied('RECONCILE_LINKED', {**rec, 'outcome': 'not_applied'})
        self.denied('OP_INTENT', self.apply)

    def test_intent_without_runner_link_cannot_be_reconciled_as_applied(self):
        self.fence(); self.good('OP_INTENT', self.prepare)
        self.good('RECONCILIATION_REQUIRED', {'operationId': self.prepare['operationId']})
        rec = {'operationId': self.prepare['operationId'], 'reconcileId': H('d'), 'receiptDigest': H('e'),
               'leaseDigest': None, 'pendingDigest': None, 'outcome': 'applied'}
        self.denied('RECONCILE_LINKED', rec)
        self.denied('OP_INTENT', self.apply)

    def test_real_lock_holder_death_does_not_grant_release(self):
        ready_r, ready_w = os.pipe(); pid = os.fork()
        if pid == 0:
            os.close(ready_r); os.chroot(self.root); os.chdir('/')
            journal.HostWindowJournal()
            os.write(ready_w, b'1'); signal.pause(); os._exit(1)
        os.close(ready_w)
        try:
            self.assertEqual(os.read(ready_r, 1), b'1')
            self.assertFalse(self.state()['ok'])
        finally:
            os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0); os.close(ready_r)
        state = self.state()['value']
        self.assertFalse(state['mayCommit']); self.assertFalse(state['mayRelease'])

    def test_partial_crash_and_fsync_failure_no_automatic_authority(self):
        def partial():
            with journal.HostWindowJournal() as store:
                real = os.write
                def crash(fd, data):
                    real(fd, data[:9]); os.kill(os.getpid(), signal.SIGKILL)
                journal.os.write = crash
                store.record('FENCE_RECORDED', {'evidenceDigest': H('9')})
        self.assertEqual(self.child(partial)['killed'], -signal.SIGKILL)
        self.assertFalse(self.state()['ok'])
        (self.path / '00000002.json').unlink()
        def failure():
            with journal.HostWindowJournal() as store:
                def fail(_fd): raise OSError('synthetic fsync failure')
                journal.os.fsync = fail
                store.record('FENCE_RECORDED', {'evidenceDigest': H('9')})
        self.assertFalse(self.child(failure)['ok'])
        recovered = self.state()['value']
        self.assertEqual(journal.compare_report(recovered, None)['state'], 'REVIEW_REQUIRED')
        self.assertFalse(journal.compare_report(recovered, None)['mayRelease'])

    def test_invalid_genesis_and_gap_fail_closed(self):
        (self.path / '00000001.json').unlink()
        self.assertFalse(self.state()['ok'])
        (self.path / '00000003.json').write_text('{}')
        self.assertFalse(self.state()['ok'])


if __name__ == '__main__': unittest.main(verbosity=2)
