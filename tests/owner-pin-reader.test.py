"""Root-only chroot tests of a fixed-path host pin reader, using synthetic data."""
import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import select
import signal
import tempfile
import unittest

module = Path(__file__).resolve().parents[1] / 'scripts' / 'owner_pin_reader.py'
spec = importlib.util.spec_from_file_location('owner_pin_reader', module)
reader = importlib.util.module_from_spec(spec)
import sys
sys.modules[spec.name] = reader
spec.loader.exec_module(reader)


class OwnerPinReaderTest(unittest.TestCase):
    def setUp(self):
        if os.name != 'posix' or not sys.platform.startswith('linux') or os.geteuid() != 0:
            self.skipTest('requires an isolated Linux root chroot fixture')
        self.temp = tempfile.TemporaryDirectory(prefix='reader-pin-synthetic-', dir='/tmp')
        self.root = Path(self.temp.name)
        (self.root / 'etc' / 'reader-workbench').mkdir(parents=True, mode=0o700)
        self.pin = self.root / 'etc' / 'reader-workbench' / 'owner-review-pin.json'
        der = bytes.fromhex('302a300506032b6570032100') + bytes(range(32))
        self.payload = {'format': 'reader-owner-public-pin/1',
                        'publicKeySpkiBase64': base64.b64encode(der).decode('ascii'),
                        'sha256': hashlib.sha256(der).hexdigest()}
        self.pin.write_text(json.dumps(self.payload), encoding='utf-8')
        self.pin.chmod(0o600)

    def tearDown(self):
        if hasattr(self, 'temp'):
            self.temp.cleanup()

    def load_in_chroot(self, scenario='ordinary'):
        # The real public reader receives no alternate pathname. Every child
        # sees only this test's freshly created chroot, never host /etc.
        rfd, wfd = os.pipe()
        child = os.fork()
        if child == 0:
            os.close(rfd)
            try:
                os.chroot(self.root)
                os.chdir('/')
                if scenario == 'unprivileged':
                    os.setegid(65534)
                    os.seteuid(65534)
                if scenario in ('replace-during-read', 'replace-directory-during-read'):
                    real_read = os.read
                    changed = [False]
                    def replace_during_read(fd, count):
                        value = real_read(fd, count)
                        if not changed[0] and value:
                            changed[0] = True
                            if scenario == 'replace-directory-during-read':
                                os.rename('/etc/reader-workbench', '/etc/original-directory')
                                os.mkdir('/etc/reader-workbench', 0o700)
                            else:
                                os.rename('/etc/reader-workbench/owner-review-pin.json',
                                          '/etc/reader-workbench/original')
                            with open('/etc/reader-workbench/owner-review-pin.json', 'wb') as f:
                                f.write(value)
                            os.chmod('/etc/reader-workbench/owner-review-pin.json', 0o600)
                        return value
                    reader.os.read = replace_during_read
                pin = reader.read_owner_pin()
                result = {'ok': True, 'key': pin.public_key_spki_base64, 'sha': pin.sha256}
            except Exception as error:
                result = {'ok': False, 'type': type(error).__name__}
            try:
                os.write(wfd, json.dumps(result).encode('ascii'))
            finally:
                os._exit(0)
        os.close(wfd)
        try:
            ready, _, _ = select.select([rfd], [], [], 3)
            if not ready:
                os.kill(child, signal.SIGKILL)
                os.waitpid(child, 0)
                self.fail('isolated pin reader did not finish')
            response = os.read(rfd, 4096)
        finally:
            os.close(rfd)
        _, status = os.waitpid(child, 0)
        self.assertEqual(os.waitstatus_to_exitcode(status), 0)
        return json.loads(response)

    def denied(self, scenario='ordinary'):
        self.assertEqual(self.load_in_chroot(scenario), {'ok': False, 'type': 'OwnerPinError'})

    def test_valid_fixed_path_returns_only_public_pin(self):
        self.assertEqual(self.load_in_chroot(), {'ok': True,
                         'key': self.payload['publicKeySpkiBase64'], 'sha': self.payload['sha256']})

    def test_unprivileged_rejected_before_open(self):
        self.denied('unprivileged')

    def test_symlink_and_hardlink_refused(self):
        original = self.pin.with_name('original')
        self.pin.rename(original)
        self.pin.symlink_to('original')
        self.denied()
        self.pin.unlink()
        os.link(original, self.pin)
        self.denied()

    def test_parent_symlink_and_fifo_refused(self):
        directory = self.pin.parent
        moved = directory.with_name('original-directory')
        directory.rename(moved)
        directory.symlink_to(moved.name)
        self.denied()
        directory.unlink()
        moved.rename(directory)
        self.pin.unlink()
        os.mkfifo(self.pin, 0o600)
        self.denied()

    def test_writable_directory_and_file_rejected(self):
        directory = self.pin.parent
        directory.chmod(0o777)
        self.denied()
        directory.chmod(0o700)
        self.pin.chmod(0o666)
        self.denied()

    def test_file_owner_and_extra_attributes_rejected(self):
        os.chown(self.pin, 65534, 65534)
        self.denied()
        os.chown(self.pin, 0, 0)
        os.setxattr(self.pin, 'user.synthetic-test', b'x')
        self.denied()

    def test_invalid_or_private_key_and_duplicate_json_rejected(self):
        for body in (b'not json', b'{"format":"x","format":"y"}',
                     json.dumps({**self.payload, 'sha256':'0' * 64}).encode(),
                     json.dumps({**self.payload, 'publicKeySpkiBase64':base64.b64encode(b'private key').decode()}).encode(),
                     b'x' * 1025):
            self.pin.write_bytes(body)
            self.denied()

    def test_replaced_file_during_read_rejected(self):
        self.denied('replace-during-read')

    def test_replaced_parent_during_read_rejected(self):
        self.denied('replace-directory-during-read')


if __name__ == '__main__':
    unittest.main(verbosity=2)
