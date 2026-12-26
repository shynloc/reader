"""Synthetic filesystem-only tests; no PostgreSQL, Docker or production paths."""
import importlib.util
import os
from pathlib import Path
import shutil
import unittest
from unittest.mock import patch

module_path = Path(__file__).resolve().parents[1] / 'scripts' / 'hba-durable-file-fixture.py'
spec = importlib.util.spec_from_file_location('synthetic_hba_file_fixture', module_path)
hba = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hba)


class HbaFilesTest(unittest.TestCase):
    def setUp(self):
        self.f = hba.SyntheticHbaFixture()

    def tearDown(self):
        # Cleanup only this newly-created, still-pinned synthetic root.
        self.f._validate()
        path = self.f.path
        self.f.close()
        shutil.rmtree(path)

    def simulated_probe_only(self):
        # Intentionally test-only: this is not a PostgreSQL reload/probe result.
        hba._write_exclusive(self.f.journal, 'synthetic-probes', b'synthetic-only\n')

    def test_backup_install_and_explicit_simulated_rollback(self):
        self.f.prepare()
        self.assertEqual(self.f.status(), 'PREPARED_HOLD')
        self.assertEqual(hba._read(self.f.journal, 'backup'), hba.ORIGINAL)
        self.f.install()
        self.assertEqual(hba._read(self.f.hba, 'pg_hba.conf'), hba.GATE)
        self.assertEqual(self.f.status(), 'INSTALL_OR_PROBE_UNKNOWN_HOLD')
        with self.assertRaises(RuntimeError):
            self.f.restore()
        self.simulated_probe_only()
        self.f.restore()
        self.assertEqual(hba._read(self.f.hba, 'pg_hba.conf'), hba.ORIGINAL)
        self.assertEqual(self.f.status(), 'RESTORED_RELOAD_UNVERIFIED_HOLD')

    def test_commit_unknown_cannot_restore_even_with_simulated_probe(self):
        self.f.prepare()
        self.f.install()
        self.simulated_probe_only()
        self.f.mark_commit_unknown()
        self.assertEqual(self.f.status(), 'COMMIT_UNKNOWN_HOLD')
        with self.assertRaises(RuntimeError):
            self.f.restore()
        self.assertEqual(hba._read(self.f.hba, 'pg_hba.conf'), hba.GATE)

    def test_lost_rename_response_leaves_install_uncertain_and_never_restores(self):
        self.f.prepare()
        real_replace = os.replace
        def rename_then_fail(*args, **kwargs):
            real_replace(*args, **kwargs)
            raise OSError('synthetic lost rename response')
        with patch.object(hba.os, 'replace', rename_then_fail):
            with self.assertRaises(OSError):
                self.f.install()
        self.assertEqual(hba._read(self.f.hba, 'pg_hba.conf'), hba.GATE)
        self.assertEqual(self.f.status(), 'INSTALL_OR_PROBE_UNKNOWN_HOLD')
        with self.assertRaises(RuntimeError):
            self.f.restore()

    def test_lost_restore_response_remains_held(self):
        self.f.prepare()
        self.f.install()
        self.simulated_probe_only()
        real_replace = os.replace
        def rename_then_fail(*args, **kwargs):
            real_replace(*args, **kwargs)
            raise OSError('synthetic lost restore response')
        with patch.object(hba.os, 'replace', rename_then_fail):
            with self.assertRaises(OSError):
                self.f.restore()
        self.assertEqual(self.f.status(), 'RESTORE_UNKNOWN_HOLD')
        with self.assertRaises(RuntimeError):
            self.f.restore()

    def test_process_exit_immediately_after_install_rename_stays_uncertain(self):
        # A fork shares this isolated fixture's pinned descriptors and lock.
        # Terminate the installer after the external file change but before it
        # returns or fsyncs the directory, then inspect from the surviving owner.
        # This is not a reboot, independent controller recovery, or PG probe.
        self.f.prepare()
        child = os.fork()
        if child == 0:
            real_replace = os.replace
            def rename_then_exit(*args, **kwargs):
                real_replace(*args, **kwargs)
                os._exit(41)
            try:
                with patch.object(hba.os, 'replace', rename_then_exit):
                    self.f.install()
            finally:
                os._exit(42)
        _, result = os.waitpid(child, 0)
        self.assertEqual(os.waitstatus_to_exitcode(result), 41)
        self.assertEqual(hba._read(self.f.hba, 'pg_hba.conf'), hba.GATE)
        self.assertEqual(self.f.status(), 'INSTALL_OR_PROBE_UNKNOWN_HOLD')
        with self.assertRaises(RuntimeError):
            self.f.restore()

    def test_process_exit_after_restore_rename_stays_uncertain(self):
        # Restoring bytes is a release-like action; a lost return must remain
        # held even if the surviving process sees the original fixture bytes.
        self.f.prepare()
        self.f.install()
        self.simulated_probe_only()
        child = os.fork()
        if child == 0:
            real_replace = os.replace
            def rename_then_exit(*args, **kwargs):
                real_replace(*args, **kwargs)
                os._exit(43)
            try:
                with patch.object(hba.os, 'replace', rename_then_exit):
                    self.f.restore()
            finally:
                os._exit(44)
        _, result = os.waitpid(child, 0)
        self.assertEqual(os.waitstatus_to_exitcode(result), 43)
        self.assertEqual(hba._read(self.f.hba, 'pg_hba.conf'), hba.ORIGINAL)
        self.assertEqual(self.f.status(), 'RESTORE_UNKNOWN_HOLD')
        with self.assertRaises(RuntimeError):
            self.f.restore()

    def test_symlink_and_hardlink_cannot_be_consumed(self):
        os.unlink('pg_hba.conf', dir_fd=self.f.hba)
        os.symlink('/nonexistent-synthetic-target', 'pg_hba.conf', dir_fd=self.f.hba)
        with self.assertRaises(OSError):
            self.f.prepare()
        os.unlink('pg_hba.conf', dir_fd=self.f.hba)
        hba._write_exclusive(self.f.hba, 'pg_hba.conf', hba.ORIGINAL)
        os.link('pg_hba.conf', 'other', src_dir_fd=self.f.hba, dst_dir_fd=self.f.hba)
        with self.assertRaises(RuntimeError):
            self.f.prepare()

    def test_unexpected_stage_stops_install(self):
        self.f.prepare()
        hba._write_exclusive(self.f.hba, 'gate.stage', b'unexpected\n')
        with self.assertRaises(FileExistsError):
            self.f.install()
        self.assertEqual(self.f.status(), 'INSTALL_OR_PROBE_UNKNOWN_HOLD')
        with self.assertRaises(RuntimeError):
            self.f.restore()

    def test_backup_tamper_stops_install(self):
        self.f.prepare()
        fd = os.open('backup', os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW, dir_fd=self.f.journal)
        try:
            os.write(fd, b'tampered synthetic backup\n')
        finally:
            os.close(fd)
        with self.assertRaises(RuntimeError):
            self.f.install()
        self.assertEqual(hba._read(self.f.hba, 'pg_hba.conf'), hba.ORIGINAL)

    def test_backup_or_directory_confirmation_failure_prevents_install(self):
        self.f.prepare()
        real_fsync = os.fsync
        backup = os.stat('backup', dir_fd=self.f.journal, follow_symlinks=False)
        for target in ('backup', 'directory'):
            def fail_confirm(fd):
                s = os.fstat(fd)
                if ((target == 'backup' and (s.st_dev, s.st_ino) == (backup.st_dev, backup.st_ino))
                        or (target == 'directory' and fd == self.f.journal)):
                    raise OSError('synthetic confirmation sync failure')
                return real_fsync(fd)
            with patch.object(hba.os, 'fsync', fail_confirm):
                with self.assertRaises(OSError):
                    self.f.install()
            self.assertEqual(hba._read(self.f.hba, 'pg_hba.conf'), hba.ORIGINAL)
            self.assertFalse(self.f._exists('install-intent'))
        self.f.install()
        self.assertEqual(hba._read(self.f.hba, 'pg_hba.conf'), hba.GATE)

    def test_existing_xattr_is_refused(self):
        fd = os.open('pg_hba.conf', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=self.f.hba)
        try:
            os.setxattr(fd, 'user.synthetic-fixture-test', b'x')
            with self.assertRaises(RuntimeError):
                self.f.prepare()
        finally:
            os.close(fd)


if __name__ == '__main__':
    unittest.main(verbosity=2)
