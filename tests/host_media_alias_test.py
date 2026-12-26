"""Bounded Docker mount audit checks; no host, mount or production access."""
import json
import io
import pathlib
import sys
import types
import unittest
from unittest.mock import patch

if sys.platform == 'win32':
    sys.modules.setdefault('fcntl', types.ModuleType('fcntl'))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'scripts'))
import host_media_mount_audit as audit
import host_media_process_audit as processes
import host_fresh_media_volume as fresh

RID, OTHER = 'a' * 64, 'b' * 64
PATH = '/var/lib/docker/volumes/reader_media/_data'
ALIAS = '/run/reader-workbench/private-media/volume'
CONFIG = {'format':'reader-production-runner/4','runnerId':RID,'runnerName':'reader-runner',
          'runnerImage':'sha256:'+'c'*64,'mediaVolume':'reader_media'}


def inspect_payload(identifier, running, mounts, restart='no'):
    values = (identifier,'/reader-runner' if identifier == RID else '/other',
              CONFIG['runnerImage'] if identifier == RID else 'sha256:'+'d'*64,
              running, 123 if running else 0, restart, mounts)
    return '\t'.join(json.dumps(value) for value in values)+'\n'


class AliasAuditTest(unittest.TestCase):
    def check_case(self, other_running=False, other_source=None):
        runner_mount = {'Type':'bind','Source':ALIAS,'Destination':'/app/var/media','RW':True}
        other_mounts = [] if other_source is None else [{'Type':'bind','Source':other_source,'Destination':'/elsewhere','RW':True}]
        def command(args):
            if args[:2] == ['container','ls']: return RID+'\n'+OTHER+'\n'
            target = args[-1]
            return inspect_payload(target, True if target == RID else other_running,
                                   [runner_mount] if target == RID else other_mounts)
        with patch.object(audit.docker, '_exec', side_effect=command), \
             patch.object(audit.peer, '_start_ticks', return_value=7), \
             patch.object(audit.os.path, 'realpath', side_effect=lambda value:value), \
             patch.object(audit.os.path, 'normpath', side_effect=lambda value:value), \
             patch.object(audit.os.path, 'isabs', side_effect=lambda value:value.startswith('/')):
            return audit._inspect(CONFIG, PATH)

    def test_only_reviewed_runner_can_use_alias(self):
        result = self.check_case()
        self.assertEqual([item[3] for item in result], ['reviewed-runner'])

    def test_running_container_cannot_bind_alias_parent(self):
        with self.assertRaises(audit.MediaMountAuditError):
            self.check_case(other_running=True, other_source='/run/reader-workbench/private-media')

    def test_running_container_cannot_bind_original_volume_parent(self):
        with self.assertRaises(audit.MediaMountAuditError):
            self.check_case(other_running=True, other_source='/var/lib/docker/volumes/reader_media')


class ExistingAccessAuditTest(unittest.TestCase):
    def test_foreign_writable_mount_is_refused(self):
        process_stat = '42 (worker) S 1 1 1 0 -1 0 0 0'
        mount = ('8:1','/media-volume','/mnt',['rw'])
        with patch('builtins.open', return_value=io.StringIO(process_stat)), \
             patch.object(processes.os, 'stat', return_value=types.SimpleNamespace(st_ino=2)), \
             patch.object(processes, '_mounts', return_value=[mount]):
            with self.assertRaises(processes.MediaProcessAuditError):
                processes._scan_process(42, 2049, {(2049,1)}, {(2049,2)}, '8:1', '/media-volume', 1)


class FreshVolumeAuditTest(unittest.TestCase):
    def test_label_binds_new_volume_and_mismatch_is_refused(self):
        name = 'readerwb-media-' + 'e' * 32
        path = '/var/lib/docker/volumes/' + name + '/_data'
        item = {'Name':name,'Driver':'local','Scope':'local','Mountpoint':path,'Options':{},'Labels':{'reader.fresh-media':'f'*64}}
        with patch.object(fresh.docker, '_exec', return_value=json.dumps(item)), \
             patch.object(fresh.os.path, 'realpath', side_effect=lambda value:value):
            self.assertEqual(fresh._volume(name,'f'*64),path)
            with self.assertRaises(fresh.FreshMediaError):
                fresh._volume(name,'0'*64)

    def test_existing_writable_file_descriptor_is_refused(self):
        def stat_path(path):
            if path.endswith('/ns/mnt'): return types.SimpleNamespace(st_ino=1)
            if '/fd/' in path: return types.SimpleNamespace(st_dev=2049,st_ino=2)
            return types.SimpleNamespace(st_dev=2049,st_ino=99)
        with patch('builtins.open', return_value=io.StringIO('42 (worker) S 1 1 1 0 -1 0 0 0')), \
             patch.object(processes.os, 'stat', side_effect=stat_path), \
             patch.object(processes.os, 'listdir', return_value=['3']), \
             patch.object(processes, '_fd_flags', return_value=1):
            with self.assertRaises(processes.MediaProcessAuditError):
                processes._scan_process(42, 2049, {(2049,1)}, {(2049,2)}, '8:1', '/media-volume', 1)

    def test_existing_shared_writable_mapping_is_refused(self):
        def fake_open(path, *args, **kwargs):
            if path.endswith('/stat'): return io.StringIO('42 (worker) S 1 1 1 0 -1 0 0 0')
            if path.endswith('/maps'): return io.StringIO('1000-2000 rw-s 00000000 08:01 2 /tmp/file\n')
            raise AssertionError(path)
        def stat_path(path):
            if path.endswith('/ns/mnt'): return types.SimpleNamespace(st_ino=1)
            return types.SimpleNamespace(st_dev=2049,st_ino=99)
        with patch('builtins.open', side_effect=fake_open), \
             patch.object(processes.os, 'stat', side_effect=stat_path), \
             patch.object(processes.os, 'listdir', return_value=[]), \
             patch.object(processes.os, 'makedev', side_effect=lambda major, minor:2049, create=True):
            with self.assertRaises(processes.MediaProcessAuditError):
                processes._scan_process(42, 2049, {(2049,1)}, {(2049,2)}, '8:1', '/media-volume', 1)


if __name__ == '__main__':
    unittest.main()
