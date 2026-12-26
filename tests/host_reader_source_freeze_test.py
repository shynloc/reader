"""Pure source-freeze protocol checks, without Docker or a real database."""
import pathlib
import sys
import types
import unittest
from unittest.mock import patch

if sys.platform == 'win32':
    sys.modules.setdefault('fcntl',types.ModuleType('fcntl'))
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[1]/'scripts'))
import host_reader_source_freeze as freeze


class SourceLockTest(unittest.TestCase):
    def setUp(self):
        self.holder=freeze.SourceFreeze.__new__(freeze.SourceFreeze)
        self.holder.policy={'databaseOid':'101','systemIdentifier':'202'}
        self.facts={'backendPid':42,'backendStart':'2026-10-30 12:00:00+00',
                    'backendStartEpochMicros':'1793361600000000','databaseOid':'101','systemIdentifier':'202',
                    'databaseName':'reader','userName':'reader','inRecovery':False,'serverVersion':160014,
                    'unsupportedRoles':0,'readerRoleProblem':False,'readerMemberships':0,'databaseAclProblem':False,'roleSettings':0,'tables':sorted(freeze._TABLES),
                    'sequenceNames':sorted(freeze._SEQUENCES),'otherRelations':0,'unsupportedRelations':0,'largeObjects':0,'shareLocks':6,
                    'sequences':{name:'42:true' for name in freeze._SEQUENCES},'snapshotId':'00000003-0000001B-1'}

    def test_rejects_unlocked_or_unknown_source_tables(self):
        self.holder._validate(self.facts,True)
        for changed in ({**self.facts,'shareLocks':5},{**self.facts,'tables':sorted(freeze._TABLES)+['unknown']},{**self.facts,'otherRelations':1},{**self.facts,'unsupportedRelations':1},{**self.facts,'largeObjects':1},{**self.facts,'unsupportedRoles':1},{**self.facts,'readerMemberships':1},{**self.facts,'databaseAclProblem':True},{**self.facts,'roleSettings':1}):
            with self.assertRaises(freeze.ReaderFreezeError): self.holder._validate(changed,True)

    def test_sequence_drift_invalidates_live_freeze(self):
        self.holder.policy_sha='a'*64; self.holder.identity=(100,'5'); self.holder.store=types.SimpleNamespace(check=lambda:None)
        self.holder.backend_pid=42; self.holder.backend_start=self.facts['backendStart']
        self.holder.backend_start_micros=self.facts['backendStartEpochMicros']; self.holder.initial=self.facts
        current={k:v for k,v in self.facts.items() if k!='snapshotId'}
        current['sequences']={**current['sequences'],'topics_id_seq':'43:true'}
        with patch.object(freeze,'_policy',return_value=(self.holder.policy,self.holder.policy_sha)), \
             patch.object(freeze,'_container',return_value=self.holder.identity), \
             patch.object(self.holder,'_execute',return_value=current):
            with self.assertRaises(freeze.ReaderFreezeError): self.holder._check()

    def test_snapshot_is_exported_only_when_requested(self):
        self.assertIn('pg_export_snapshot()',freeze._query(True))
        self.assertNotIn('pg_export_snapshot()',freeze._query(False))
        self.assertIn("l.mode='ShareLock'",freeze._query(False))

    def test_dead_backend_never_reports_frozen(self):
        self.holder.policy_sha='a'*64; self.holder.identity=(100,'5'); self.holder.store=types.SimpleNamespace(check=lambda:None)
        with patch.object(freeze,'_policy',return_value=(self.holder.policy,self.holder.policy_sha)), \
             patch.object(freeze,'_container',return_value=self.holder.identity), \
             patch.object(self.holder,'_execute',side_effect=freeze.ReaderFreezeError('lost backend')):
            with self.assertRaises(freeze.ReaderFreezeError): self.holder._check()


if __name__=='__main__': unittest.main()
