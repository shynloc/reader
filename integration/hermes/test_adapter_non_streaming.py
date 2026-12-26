"""Offline checks for the version adapter; no Hermes, network or secrets."""
import unittest
from types import SimpleNamespace

import hermes_adapter_0215 as adapter


class NonStreamingCronAgentTests(unittest.TestCase):
    def test_wrapper_disables_streaming_on_constructed_agent(self):
        received = []
        def original(*args, **kwargs):
            received.append((args, kwargs))
            return SimpleNamespace(_disable_streaming=False, model='unchanged')
        scheduler = SimpleNamespace(_construct_cron_agent=original)
        adapter.force_non_streaming_cron_agent(scheduler)
        agent = scheduler._construct_cron_agent('argument', session_id='one')
        self.assertIs(agent._disable_streaming, True)
        self.assertEqual(agent.model, 'unchanged')
        self.assertEqual(received, [(('argument',), {'session_id': 'one'})])

    def test_missing_constructor_or_incompatible_agent_is_refused(self):
        with self.assertRaises(RuntimeError):
            adapter.force_non_streaming_cron_agent(SimpleNamespace())
        scheduler = SimpleNamespace(_construct_cron_agent=lambda: SimpleNamespace())
        adapter.force_non_streaming_cron_agent(scheduler)
        with self.assertRaises(RuntimeError):
            scheduler._construct_cron_agent()


if __name__ == '__main__':
    unittest.main()
