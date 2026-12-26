"""Offline request routing tests; no sockets, credentials or services."""
import base64
import json
import socketserver
import unittest
from unittest.mock import patch

# Windows lacks UnixStreamServer; these tests exercise only the pure routing
# function and never instantiate a server or create a socket.
if not hasattr(socketserver, 'UnixStreamServer'):
    socketserver.UnixStreamServer = socketserver.TCPServer
import fixed_egress_relay as relay


class FixedRelayRoutingTests(unittest.TestCase):
    def setUp(self):
        self.config = {
            'workbench_base_url': 'https://workbench.invalid',
            'model_base_url': 'https://model.invalid',
            'reader_base_url': 'https://reader.invalid',
            'model_path': '/v1/chat/completions', 'model_auth_mode': 'bearer',
            '_workbench_token': 'workbench-test-secret',
            '_model_token': 'model-test-secret', '_reader_token': 'reader-test-secret',
        }

    @staticmethod
    def request(service, path, method, headers=None, body=None):
        return {'service': service, 'path': path, 'method': method,
                'headers': headers or {},
                'body': base64.b64encode(json.dumps(body).encode()).decode() if body is not None else None}

    def test_workbench_and_model_receive_only_their_own_credential(self):
        workbench = self.request('workbench', '/api/workbench/health', 'GET',
                                 {'Authorization': 'Bearer ' + relay.BRIDGE_PLACEHOLDER})
        upstream, _, _, headers, _ = relay.validate_request(workbench, self.config, 123)
        self.assertEqual(upstream, self.config['workbench_base_url'])
        self.assertEqual(headers['Authorization'], 'Bearer ' + self.config['_workbench_token'])
        model = self.request('model', '/v1/chat/completions', 'POST',
                             {'Authorization': 'Bearer ' + relay.MODEL_PLACEHOLDER},
                             {'messages': [], 'stream': False})
        upstream, _, _, headers, _ = relay.validate_request(model, self.config, 123)
        self.assertEqual(upstream, self.config['model_base_url'])
        self.assertEqual(headers['Authorization'], 'Bearer ' + self.config['_model_token'])
        with self.assertRaises(ValueError):
            relay.validate_request({**model, 'body': base64.b64encode(b'{"stream":true}').decode()}, self.config, 123)

    def test_reader_admin_and_public_use_different_auth_paths(self):
        digest = self.request('reader-admin', '/api/admin/digests', 'POST',
                              {'Authorization': 'Bearer ' + relay.READER_PLACEHOLDER, 'Content-Type': 'application/json'},
                              {'topic_slug': 'ai', 'digest_date': '2026-10-30', 'notify': True})
        with patch.object(relay, 'require_reader_unit'):
            _, _, path, headers, raw = relay.validate_request(digest, self.config, 123)
        self.assertEqual(path, '/api/admin/digests/conditional')
        self.assertEqual(headers['Authorization'], 'Bearer ' + self.config['_reader_token'])
        self.assertEqual((json.loads(raw)['notify'], json.loads(raw)['create_only']), (False, True))
        with patch.object(relay, 'reader_run_context'):
            _, _, _, headers, _ = relay.validate_request(self.request('reader-public', '/rss.xml', 'GET'), self.config, 123)
        self.assertNotIn('Authorization', headers)

    def test_unknown_service_is_refused(self):
        with self.assertRaises(ValueError):
            relay.validate_request(self.request('unapproved', '/anything', 'GET'), self.config, 123)


if __name__ == '__main__':
    unittest.main()
