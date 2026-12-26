import tempfile
from pathlib import Path
import unittest

import x_profile_reported as reported


class Bridge:
    def __init__(self):
        self.calls = []
        self.fail_once = False

    def report(self, role, data, key):
        self.calls.append((role, data, key))
        if self.fail_once:
            self.fail_once = False
            raise RuntimeError('connection_lost_after_possible_commit')
        return {'item': {'id': 'record'}}


class ReportTests(unittest.TestCase):
    def test_reports_each_actual_outcome(self):
        for status, code in [('ok', 'saved'), ('no_new_content', 'already_observed'), ('failed', 'x_read_failed')]:
            with self.subTest(code=code), tempfile.TemporaryDirectory() as name:
                bridge = Bridge()
                self.assertEqual(reported.run(bridge, Path(name), lambda: (status, code)), (status, code))
                role, data, key = bridge.calls[0]
                self.assertEqual(role, 'x-ops')
                self.assertEqual(data['status'], status)
                self.assertEqual('lastSuccessAt' in data, status != 'failed')
                self.assertTrue(key.startswith('x-profile-run:'))
                self.assertFalse((Path(name) / 'pending.json').exists())

    def test_uncertain_report_is_replayed_before_new_sync(self):
        with tempfile.TemporaryDirectory() as name:
            directory = Path(name)
            bridge = Bridge()
            bridge.fail_once = True
            with self.assertRaises(RuntimeError):
                reported.run(bridge, directory, lambda: ('ok', 'saved'))
            self.assertTrue((directory / 'pending.json').exists())
            reported.run(bridge, directory, lambda: ('no_new_content', 'already_observed'))
            self.assertEqual(bridge.calls[0], bridge.calls[1])
            self.assertNotEqual(bridge.calls[1][2], bridge.calls[2][2])
            self.assertFalse((directory / 'pending.json').exists())


if __name__ == '__main__':
    unittest.main()
