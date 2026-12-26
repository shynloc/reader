import datetime as dt
import tempfile
from pathlib import Path
import unittest

import x_profile_sync as sync

PROFILE = 'ID: @Example (12345)\nName: Example\nBio: test\nFollowers: 123  Following: 4  Posts: 9\nlimits: ok'
ACCOUNT = {'id': 'account-1', 'revision': 3, 'data': {'platform': 'x', 'handle': '@example', 'timezone': 'Asia/Shanghai'}}


class FakeBridge:
    def __init__(self):
        self.create_calls = []; self.attest_calls = []; self.fail_create_once = False
        self.account = ACCOUNT
    def list(self, kind, limit, offset):
        assert kind == 'accounts'
        return {'items': [self.account], 'nextOffset': None}
    def get(self, kind, record_id):
        assert kind == 'accounts' and record_id == ACCOUNT['id']
        return {'item': self.account}
    def create(self, kind, payload, key):
        assert kind == 'metrics'
        self.create_calls.append((payload, key))
        if self.fail_create_once:
            self.fail_create_once = False
            raise sync.client.BridgeError('network_or_protocol_error')
        return {'item': {'id': 'metric-1', 'revision': 1}}
    def attest_metric(self, payload, key):
        self.attest_calls.append((payload, key))
        return {'item': {'id': payload['id'], 'revision': 2}}


class ProfileSyncTests(unittest.TestCase):
    def test_exact_parser_and_bio_cannot_replace_tail_counters(self):
        raw = PROFILE.replace('Bio: test', 'Bio: test\nFollowers: 999  Following: 999  Posts: 999')
        value = sync.parse_profile(raw)
        self.assertEqual(value['values'], {'followers': 123, 'following': 4, 'posts': 9})
        with self.assertRaises(sync.SyncError): sync.parse_profile('ID: @Example (12345)\nName: X\nBio: y\nFollowers: -1  Following: 4  Posts: 9')
        with self.assertRaises(sync.SyncError): sync.parse_profile(PROFILE.replace('Followers: 123 ', 'Followers: 9007199254740992 '))

    def test_account_identity_and_timezone(self):
        profile = sync.parse_profile(PROFILE)
        self.assertTrue(sync.account_matches(ACCOUNT, profile))
        self.assertFalse(sync.account_matches({'data': {**ACCOUNT['data'], 'externalId': '999'}}, profile))
        self.assertFalse(sync.account_matches({'data': {**ACCOUNT['data'], 'handle': '@other'}}, profile))
        legacy_id = 'legacy-studio-account-x'
        legacy = {'id': legacy_id, 'data': {**ACCOUNT['data'], 'origin': 'legacy-studio', 'externalId': legacy_id}}
        self.assertTrue(sync.account_matches(legacy, profile))
        self.assertFalse(sync.account_matches({**legacy, 'data': {**legacy['data'], 'externalId': 'another-import-id'}}, profile))

    def test_automatic_snapshot_is_idempotent_and_attests_exact_input(self):
        with tempfile.TemporaryDirectory() as name:
            d = Path(name); b = FakeBridge(); t = dt.datetime(2026, 10, 31, 0, tzinfo=dt.timezone.utc)
            result = sync.sync(b, d, lambda: sync.parse_profile(PROFILE), t)
            self.assertEqual(result['status'], 'saved')
            self.assertEqual(len(b.create_calls), 1)
            payload, key = b.create_calls[0]
            self.assertEqual(payload['asOf'], '2026-10-31')
            self.assertEqual(payload['values']['followers'], 123)
            self.assertNotIn('Bio', str(payload))
            attestation, attest_key = b.attest_calls[0]
            self.assertEqual(attestation['numericInputs']['followers'], '123')
            self.assertEqual(attestation['expectedAccountRevision'], 3)
            self.assertEqual(attest_key, key + ':attest')
            self.assertEqual(sync.sync(b, d, lambda: sync.parse_profile(PROFILE), t)['status'], 'already_observed')
            self.assertEqual(len(b.create_calls), 1)

    def test_unknown_create_result_replays_exact_payload_and_key(self):
        with tempfile.TemporaryDirectory() as name:
            d = Path(name); b = FakeBridge(); b.fail_create_once = True
            t = dt.datetime(2026, 10, 31, 0, tzinfo=dt.timezone.utc)
            with self.assertRaises(sync.client.BridgeError): sync.sync(b, d, lambda: sync.parse_profile(PROFILE), t)
            self.assertEqual(sync.load_state(d / 'state.json')['phase'], 'create')
            sync.sync(b, d, lambda: self.fail('must not re-read upstream'), t + dt.timedelta(minutes=10))
            self.assertEqual(b.create_calls[0], b.create_calls[1])
            self.assertEqual(len(b.attest_calls), 1)

    def test_pending_account_revision_change_refuses(self):
        with tempfile.TemporaryDirectory() as name:
            d = Path(name); b = FakeBridge(); b.fail_create_once = True
            with self.assertRaises(sync.client.BridgeError): sync.sync(b, d, lambda: sync.parse_profile(PROFILE))
            b.account = {**ACCOUNT, 'revision': 4}
            with self.assertRaisesRegex(sync.SyncError, 'account_changed_pending'):
                sync.sync(b, d, lambda: self.fail('must not re-read upstream'))
            self.assertEqual(len(b.create_calls), 1)


if __name__ == '__main__':
    unittest.main()
