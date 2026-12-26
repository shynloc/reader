#!/usr/bin/env python3
"""Loopback-only HTTP adapter to the fixed Unix relay; off unless invoked.

It is intended to be launched inside an independently isolated network
namespace. This process itself does not create or attest that isolation.
"""
from __future__ import annotations
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import sys
import urllib.parse
import client as bridge
import relay_transport

MAX_BODY = 1_500_000


class Gateway(ThreadingHTTPServer):
    daemon_threads = True
    def __init__(self, address, socket_path, owner_uid):
        self.socket_path = socket_path
        self.owner_uid = owner_uid
        super().__init__(address, Handler)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, *_args):
        pass
    def do_GET(self):
        self.forward()
    def do_POST(self):
        self.forward()
    def do_PATCH(self):
        self.forward()
    def forward(self):
        try:
            if not self.client_address or self.client_address[0] != '127.0.0.1':
                raise ValueError('local_only')
            allowed_hosts = {'127.0.0.1:' + str(self.server.server_address[1])}
            if self.headers.get('Host') not in allowed_hosts or len(self.headers.get_all('Host', [])) != 1 or len(self.headers.get_all('Content-Length', [])) > 1:
                raise ValueError('invalid_host')
            parsed = urllib.parse.urlsplit(self.path)
            if parsed.scheme or parsed.netloc or parsed.fragment or self.headers.get('Transfer-Encoding') or self.headers.get('Expect'):
                raise ValueError('unsupported_request')
            length_text = self.headers.get('Content-Length', '0')
            if not length_text.isdigit() or int(length_text) > MAX_BODY:
                raise ValueError('invalid_length')
            length = int(length_text)
            body = self.rfile.read(length) if length else None
            if length and len(body) != length:
                raise ValueError('short_body')
            service = 'rss' if self.path == '/__reader/rss' else 'reader-evidence' if self.path == '/__reader/evidence' else 'reader-check-url' if self.path == '/__reader/check-url' else 'reader-admin' if parsed.path in ('/api/admin/runs', '/api/admin/digests') else 'reader-public' if parsed.path in ('/daily', '/rss.xml') else 'workbench' if parsed.path.startswith('/api/') else 'model'
            headers = {key: self.headers[key] for key in ('Authorization', 'api-key', 'Content-Type', 'Idempotency-Key', 'Accept') if self.headers.get(key)}
            status, content_type, response = relay_transport.request(self.server.socket_path, self.server.owner_uid, service, self.command, self.path, headers, body)
        except Exception:
            status, content_type, response = 503, 'application/json', b'{"error":"relay_unavailable"}'
        self.send_response(status)
        self.send_header('Content-Type', content_type or 'application/json')
        self.send_header('Content-Length', str(len(response)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(response)
        self.close_connection = True


def main():
    parser = bridge.SafeParser(description=__doc__)
    parser.add_argument('--enable', action='store_true')
    parser.add_argument('--port', type=int)
    parser.add_argument('--relay-socket')
    parser.add_argument('--relay-owner-uid', type=int)
    args = parser.parse_args()
    if not args.enable:
        print('{"status":"disabled","code":"gateway_disabled"}')
        return 0
    if os.name != 'posix' or not args.port or not args.relay_socket or args.relay_owner_uid is None:
        return 1
    bridge.bounded_integer(args.port, 1024, 65535, 'invalid_port')
    bridge.bounded_integer(args.relay_owner_uid, 0, 2_147_483_647, 'invalid_uid')
    with Gateway(('127.0.0.1', args.port), args.relay_socket, args.relay_owner_uid) as server:
        server.serve_forever()
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
