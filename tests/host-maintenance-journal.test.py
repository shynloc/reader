"""Real fixed-path journal tests in fresh synthetic Linux chroots only."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
module = Path(__file__).resolve().parents[1] / 'scripts' / 'host_maintenance_journal.py'
spec = importlib.util.spec_from_file_location('host_maintenance_journal', module)
journal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(journal)


class HostJournalTest(unittest.TestCase):
    def setUp(self):
        if os.name != 'posix' or not sys.platform.startswith('linux') or os.geteuid() != 0:
            self.skipTest('requires Linux root and isolated chroot')
        self.temp = tempfile.TemporaryDirectory(prefix='reader-journal-synthetic-', dir='/tmp')
        self.root = Path(self.temp.name)
        self.store = self.root / 'var/lib/reader-workbench/maintenance-journal'
        self.store.mkdir(parents=True, mode=0o700)
        self.lock = self.store / '.lock'
        self.lock.write_bytes(b'')
        self.lock.chmod(0o600)
        genesis = {'version': 1, 'sequence': 1, 'generation': 'a' * 64,
                   'state': 'PREPARING', 'previous': '0' * 64, 'evidence': 'b' * 64}
        self.first = self.store / '00000001.json'
        self.first.write_bytes(journal._encoded(genesis))
        self.first.chmod(0o600)

    def tearDown(self):
        if hasattr(self, 'temp'):
            self.temp.cleanup()

    def child(self, action):
        rfd, wfd = os.pipe()
        pid = os.fork()
        if pid == 0:
            os.close(rfd)
            try:
                os.chroot(self.root)
                os.chdir('/')
                value = action()
                response = {'ok': True, 'value': value}
            except Exception as error:
                response = {'ok': False, 'type': type(error).__name__}
            os.write(wfd, json.dumps(response).encode())
            os._exit(0)
        os.close(wfd)
        result = b''
        while True:
            chunk = os.read(rfd, 4096)
            if not chunk:
                break
            result += chunk
        os.close(rfd)
        _, status = os.waitpid(pid, 0)
        if os.waitstatus_to_exitcode(status) != 0:
            return {'killed': os.waitstatus_to_exitcode(status)}
        return json.loads(result)

    def read(self):
        def action():
            with journal.HostMaintenanceJournal() as store:
                return [x['state'] for x in store.snapshot()]
        return self.child(action)

    def append(self, state='FENCE_ACTIVE'):
        def action():
            with journal.HostMaintenanceJournal() as store:
                return store.append(state, 'c' * 64)['state']
        return self.child(action)

    def denied(self):
        self.assertEqual(self.read(), {'ok': False, 'type': 'JournalError'})

    def test_valid_append_and_reopen_only_report_record(self):
        self.assertEqual(self.append(), {'ok': True, 'value': 'FENCE_ACTIVE'})
        self.assertEqual(self.read(), {'ok': True, 'value': ['PREPARING', 'FENCE_ACTIVE']})
        self.assertEqual(self.append('RELEASED'), {'ok': False, 'type': 'JournalError'})
        self.assertEqual(self.read()['value'][-1], 'FENCE_ACTIVE')

    def test_uncertain_commit_is_recorded_until_explicit_reconciliation(self):
        self.assertEqual(self.append('FENCE_ACTIVE')['ok'], True)
        self.assertEqual(self.append('COMMIT_PENDING')['ok'], True)
        self.assertEqual(self.append('RELEASE_READY')['ok'], False)
        self.assertEqual(self.append('RECONCILIATION_REQUIRED')['ok'], True)
        self.assertEqual(self.read()['value'][-1], 'RECONCILIATION_REQUIRED')
        self.assertEqual(self.append('RELEASED')['ok'], False)
        self.assertEqual(self.append('COMMIT_CONFIRMED')['ok'], True)
        self.assertEqual(self.append('RELEASE_READY')['ok'], True)
        self.assertEqual(self.append('RELEASED')['ok'], True)
        self.assertEqual(self.read()['value'][-1], 'RELEASED')

    def test_empty_missing_corrupt_gap_and_unknown_entries_refused(self):
        self.first.unlink()
        self.denied()
        self.setUpRecord()
        for contents in (b'{', b'{"state":"PREPARING","state":"RELEASED"}', b'{}', b'x' * 4097):
            self.first.write_bytes(contents)
            self.denied()
        self.setUpRecord()
        (self.store / '00000003.json').write_bytes(b'x')
        self.denied()
        (self.store / '00000003.json').unlink()
        (self.store / 'unknown').write_bytes(b'x')
        self.denied()

    def setUpRecord(self):
        record = {'version': 1, 'sequence': 1, 'generation': 'a' * 64,
                  'state': 'PREPARING', 'previous': '0' * 64, 'evidence': 'b' * 64}
        self.first.write_bytes(journal._encoded(record))
        self.first.chmod(0o600)

    def test_symlink_hardlink_mode_xattr_and_unprivileged_refused(self):
        real = self.store / 'real'
        self.first.rename(real)
        self.first.symlink_to('real')
        self.denied()
        self.first.unlink()
        os.link(real, self.first)
        self.denied()
        self.first.unlink()
        real.rename(self.first)
        self.first.chmod(0o666)
        self.denied()
        self.first.chmod(0o600)
        os.setxattr(self.first, 'user.fixture', b'x')
        self.denied()
        os.removexattr(self.first, 'user.fixture')
        self.store.chmod(0o777)
        self.denied()
        self.store.chmod(0o700)
        def unprivileged():
            os.setegid(65534)
            os.seteuid(65534)
            journal.HostMaintenanceJournal()
        self.assertEqual(self.child(unprivileged), {'ok': False, 'type': 'JournalError'})

    def test_parent_symlink_and_fifo_refused(self):
        moved = self.store.with_name('original')
        self.store.rename(moved)
        self.store.symlink_to('original')
        self.denied()
        self.store.unlink()
        moved.rename(self.store)
        self.first.unlink()
        os.mkfifo(self.first, 0o600)
        self.denied()

    def test_real_process_lock_and_killed_holder(self):
        ready_r, ready_w = os.pipe()
        pid = os.fork()
        if pid == 0:
            os.close(ready_r)
            os.chroot(self.root)
            os.chdir('/')
            journal.HostMaintenanceJournal()
            os.write(ready_w, b'1')
            signal.pause()
            os._exit(1)
        os.close(ready_w)
        try:
            self.assertEqual(os.read(ready_r, 1), b'1')
            self.denied()
        finally:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            os.close(ready_r)
        self.assertEqual(self.read()['value'], ['PREPARING'])

    def test_lock_replacement_invalidates_open_holder(self):
        def action():
            with journal.HostMaintenanceJournal() as store:
                os.rename('/var/lib/reader-workbench/maintenance-journal/.lock',
                          '/var/lib/reader-workbench/maintenance-journal/old-lock')
                fd = os.open('/var/lib/reader-workbench/maintenance-journal/.lock',
                             os.O_CREAT | os.O_WRONLY, 0o600)
                os.close(fd)
                store.snapshot()
        self.assertEqual(self.child(action), {'ok': False, 'type': 'JournalError'})
        self.denied()

    def test_partial_write_and_fsync_failure_do_not_report_success(self):
        def partial():
            with journal.HostMaintenanceJournal() as store:
                real_write = os.write
                def kill_after_partial(fd, data):
                    real_write(fd, data[:7])
                    os.kill(os.getpid(), signal.SIGKILL)
                journal.os.write = kill_after_partial
                store.append('FENCE_ACTIVE', 'c' * 64)
        self.assertEqual(self.child(partial)['killed'], -signal.SIGKILL)
        self.denied()
        (self.store / '00000002.json').unlink()
        def fail_fsync():
            with journal.HostMaintenanceJournal() as store:
                def fail(_fd):
                    raise OSError('synthetic fsync failure')
                journal.os.fsync = fail
                store.append('FENCE_ACTIVE', 'c' * 64)
        self.assertEqual(self.child(fail_fsync), {'ok': False, 'type': 'JournalError'})
        # The complete but uncertain record can be observed after restart; it is
        # never proof of a fence, successful durability, or permission to release.
        self.assertEqual(self.read()['value'][-1], 'FENCE_ACTIVE')

    def test_kill_around_file_and_directory_sync_never_proves_release(self):
        for kill_phase in ('before-file', 'after-file', 'after-directory'):
            def action():
                with journal.HostMaintenanceJournal() as store:
                    real_fsync = os.fsync
                    calls = [0]
                    def interrupt(fd):
                        calls[0] += 1
                        if kill_phase == 'before-file' and calls[0] == 1:
                            os.kill(os.getpid(), signal.SIGKILL)
                        real_fsync(fd)
                        if ((kill_phase == 'after-file' and calls[0] == 1)
                                or (kill_phase == 'after-directory' and calls[0] == 2)):
                            os.kill(os.getpid(), signal.SIGKILL)
                    journal.os.fsync = interrupt
                    store.append('FENCE_ACTIVE', 'c' * 64)
            self.assertEqual(self.child(action)['killed'], -signal.SIGKILL)
            # Readable content cannot identify whether the writer received its
            # durability confirmation or whether any external fence exists.
            self.assertEqual(self.read()['value'], ['PREPARING', 'FENCE_ACTIVE'])
            (self.store / '00000002.json').unlink()

    def test_directory_sync_failure_poisoned_instance(self):
        def action():
            with journal.HostMaintenanceJournal() as store:
                real_fsync = os.fsync
                calls = [0]
                def fail_directory(fd):
                    calls[0] += 1
                    if calls[0] == 2:
                        raise OSError('synthetic directory sync failure')
                    real_fsync(fd)
                journal.os.fsync = fail_directory
                try:
                    store.append('FENCE_ACTIVE', 'c' * 64)
                except journal.JournalError:
                    pass
                store.snapshot()
        self.assertEqual(self.child(action), {'ok': False, 'type': 'JournalError'})
        self.assertEqual(self.read()['value'], ['PREPARING', 'FENCE_ACTIVE'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
