#!/usr/bin/env python3
"""Fixed-destination Unix relay for a future Reader Hermes sandbox.

This is a host-side component, not a sandbox or a production authorization. It
never starts itself. It accepts length-prefixed JSON from one configured Unix
UID and forwards only fixed, bounded operations to configured destinations.
"""
from __future__ import annotations
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
from pathlib import Path
import socket
import socketserver
import ssl
import stat
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import client as bridge
import rss_relay

MAX_BODY = 1_500_000
MAX_REPLY = 2_000_000
MAX_FRAME = 2_800_000
MAX_CLIENTS = 8
BRIDGE_PLACEHOLDER = 'rwb_' + '0' * 32
MODEL_PLACEHOLDER = 'reader-relay-placeholder'
READER_PLACEHOLDER = 'reader-admin-relay-placeholder'
LIMIT = threading.BoundedSemaphore(MAX_CLIENTS)
ACTIVE_LOCK = threading.Lock()
ACTIVE = 0
READER_LOCK = threading.Lock()
READER_RUNS = {}


def load_relay_config(path):
    file = Path(path)
    if not file.is_absolute() or str(file.resolve(strict=True)) != str(file):
        raise ValueError('invalid_relay_config')
    info = file.stat(follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > 16000:
        raise ValueError('invalid_relay_config')
    with file.open('r', encoding='utf-8') as stream:
        value = json.load(stream)
    keys = {'socket_path', 'allowed_uid', 'allowed_gid', 'workbench_base_url', 'workbench_token_file', 'model_base_url', 'model_token_file', 'model_auth_mode', 'model_path', 'timeout_seconds'}
    optional = {'rss_feeds_file', 'reader_base_url', 'reader_token_file', 'reader_state_dir'}
    if not isinstance(value, dict) or not keys <= set(value) or set(value) - keys - optional or len(set(value) & {'reader_base_url', 'reader_token_file', 'reader_state_dir'}) not in (0, 3):
        raise ValueError('invalid_relay_config')
    value['_rss_urls'] = rss_relay.load_feed_urls(value.get('rss_feeds_file'))
    value['_source_domains'] = rss_relay.load_source_domains(value.get('rss_feeds_file'))
    if not isinstance(value['allowed_uid'], int) or isinstance(value['allowed_uid'], bool) or value['allowed_uid'] <= 0:
        raise ValueError('invalid_relay_config')
    if not isinstance(value['allowed_gid'], int) or isinstance(value['allowed_gid'], bool) or value['allowed_gid'] <= 0:
        raise ValueError('invalid_relay_config')
    value['workbench_base_url'] = bridge.base_address(value['workbench_base_url'])
    value['_workbench_token'] = read_private_token(value['workbench_token_file'], 300)
    if not re.fullmatch(r'rwb_[A-Za-z0-9_-]{32,128}', value['_workbench_token']):
        raise ValueError('invalid_relay_config')
    value['_model_token'] = read_private_token(value['model_token_file'], 4096)
    if 'reader_base_url' in value:
        value['reader_base_url'] = bridge.base_address(value['reader_base_url'])
        value['_reader_token'] = read_private_token(value['reader_token_file'], 4096)
        if value['_reader_token'] in (value['_workbench_token'], value['_model_token']):
            raise ValueError('reader_credential_must_be_independent')
        directory = Path(value['reader_state_dir'])
        if not directory.is_absolute() or str(directory.resolve(strict=True)) != str(directory):
            raise ValueError('invalid_reader_state')
        for parent_path in [directory, *directory.parents]:
            parent = parent_path.stat(follow_symlinks=False)
            if not stat.S_ISDIR(parent.st_mode) or parent.st_uid not in (0, os.geteuid()) or parent.st_mode & 0o022:
                raise ValueError('invalid_reader_state')
        if directory.stat().st_uid != os.geteuid() or stat.S_IMODE(directory.stat().st_mode) != 0o700:
            raise ValueError('invalid_reader_state')
    if value['model_auth_mode'] not in ('bearer', 'api-key'):
        raise ValueError('invalid_relay_config')
    value['model_base_url'] = bridge.base_address(value['model_base_url'])
    if not isinstance(value['model_path'], str) or value['model_path'] not in ('/v1/chat/completions', '/chat/completions', '/v1/responses', '/responses'):
        raise ValueError('invalid_relay_config')
    bridge.bounded_integer(value['timeout_seconds'], 1, 60, 'invalid_timeout')
    socket_path = Path(value['socket_path'])
    if not socket_path.is_absolute() or socket_path.name in ('', '.', '..') or str(socket_path.parent.resolve(strict=True)) != str(socket_path.parent):
        raise ValueError('invalid_relay_config')
    parent = socket_path.parent.stat(follow_symlinks=False)
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.geteuid() or parent.st_mode & 0o022:
        raise ValueError('unsafe_socket_directory')
    return value


def read_private_token(path, limit):
    file = Path(path)
    if not file.is_absolute() or str(file.resolve(strict=True)) != str(file):
        raise ValueError('invalid_credential')
    for ancestor in [file.parent, *file.parent.parents]:
        parent = ancestor.stat(follow_symlinks=False)
        if not stat.S_ISDIR(parent.st_mode) or parent.st_uid not in (0, os.geteuid()) or parent.st_mode & 0o022:
            raise ValueError('invalid_credential')
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > limit or os.listxattr(fd):
            raise ValueError('invalid_credential')
        raw = os.read(fd, limit + 1)
        if len(raw) > limit:
            raise ValueError('invalid_credential')
        token = raw.decode('utf-8').strip()
    finally:
        os.close(fd)
    if not token or any(ord(char) <= 32 or ord(char) == 127 for char in token):
        raise ValueError('invalid_credential')
    return token


def receive_exact(sock, size):
    result = bytearray()
    while len(result) < size:
        part = sock.recv(min(65536, size - len(result)))
        if not part:
            raise ValueError('truncated_request')
        result.extend(part)
    return bytes(result)


def validate_request(request, config, peer_pid):
    if not isinstance(request, dict) or set(request) != {'service', 'method', 'path', 'headers', 'body'}:
        raise ValueError('invalid_request')
    service, method, path = request['service'], request['method'], request['path']
    if service == 'workbench':
        bridge.allowed_request(path, method)
        upstream = config['workbench_base_url']
    elif service == 'model' and method == 'POST' and path == config['model_path']:
        upstream = config['model_base_url']
    elif service == 'reader-admin' and method == 'POST' and path in ('/api/admin/runs', '/api/admin/digests') and 'reader_base_url' in config:
        require_reader_unit(peer_pid)
        upstream = config['reader_base_url']
    elif service == 'reader-public' and method == 'GET' and 'reader_base_url' in config:
        reader_run_context(peer_pid)
        parts = urllib.parse.urlsplit(path)
        if parts.scheme or parts.netloc or parts.fragment:
            raise ValueError('endpoint_not_allowed')
        if parts.path == '/rss.xml' and not parts.query:
            pass
        elif parts.path == '/daily':
            pairs = urllib.parse.parse_qsl(parts.query, keep_blank_values=True, strict_parsing=True)
            query = dict(pairs)
            if len(pairs) != 2 or set(query) != {'topic', 'date'} or len(query['topic']) > 80 or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', query['topic']):
                raise ValueError('endpoint_not_allowed')
            bridge.business_date(query['date'])
            path = '/daily?' + urllib.parse.urlencode({'topic': query['topic'], 'date': query['date']})
        else:
            raise ValueError('endpoint_not_allowed')
        upstream = config['reader_base_url']
    else:
        raise ValueError('endpoint_not_allowed')
    headers = request['headers']
    if not isinstance(headers, dict) or set(headers) - {'Authorization', 'api-key', 'Content-Type', 'Idempotency-Key', 'Accept'}:
        raise ValueError('invalid_headers')
    for key, value in headers.items():
        if not isinstance(value, str) or len(value) > 512 or '\r' in value or '\n' in value:
            raise ValueError('invalid_headers')
    if service == 'workbench':
        if headers.get('Authorization') != 'Bearer ' + BRIDGE_PLACEHOLDER or 'api-key' in headers:
            raise ValueError('placeholder_required')
        headers = {**headers, 'Authorization': 'Bearer ' + config['_workbench_token']}
    elif service == 'model':
        auth, api_key = headers.get('Authorization'), headers.get('api-key')
        if (auth is not None and auth != 'Bearer ' + MODEL_PLACEHOLDER) or (api_key is not None and api_key != MODEL_PLACEHOLDER) or (auth is None and api_key is None):
            raise ValueError('placeholder_required')
        headers = {key:value for key,value in headers.items() if key not in ('Authorization', 'api-key')}
        if config['model_auth_mode'] == 'bearer':
            headers['Authorization'] = 'Bearer ' + config['_model_token']
        else:
            headers['api-key'] = config['_model_token']
    elif service == 'reader-admin':
        if headers.get('Authorization') != 'Bearer ' + READER_PLACEHOLDER or set(headers) - {'Authorization', 'Content-Type', 'Accept'} or headers.get('Content-Type') != 'application/json':
            raise ValueError('placeholder_required')
        headers = {**headers, 'Authorization': 'Bearer ' + config['_reader_token']}
    else:
        if set(headers) - {'Accept'} or request['body'] is not None:
            raise ValueError('invalid_public_request')
    body = request['body']
    if body is None:
        raw = None
    elif isinstance(body, str):
        raw = base64.b64decode(body, validate=True)
        if len(raw) > MAX_BODY:
            raise ValueError('body_too_large')
    else:
        raise ValueError('invalid_request')
    if service == 'reader-admin':
        try:
            payload = json.loads(raw or b'')
        except (ValueError, UnicodeError):
            raise ValueError('invalid_reader_request')
        if not isinstance(payload, dict):
            raise ValueError('invalid_reader_request')
        if path == '/api/admin/runs':
            action = payload.get('action')
            if action == 'start':
                valid = set(payload) <= {'action', 'digest_date', 'message', 'stats'}
            elif action == 'finish':
                valid = set(payload) <= {'action', 'id', 'status', 'digest_date', 'message', 'stats'} and isinstance(payload.get('id'), int) and not isinstance(payload.get('id'), bool) and payload['id'] > 0 and payload.get('status') in ('ok', 'failed')
            else:
                valid = False
            if not valid:
                raise ValueError('invalid_reader_run')
        else:
            if set(payload) - {'topic_slug', 'digest_date', 'headline', 'overview', 'status', 'meta', 'items', 'notify', 'create_only'} or payload.get('status', 'ready') != 'ready':
                raise ValueError('invalid_reader_digest')
            # Original endpoint notifies by default and upserts. Never allow
            # either side effect in this integration; server must support the
            # create_only contract before this relay can be deployed.
            payload['notify'] = False
            payload['create_only'] = True
        raw = json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
        if len(raw) > MAX_BODY or any(token.encode('utf-8') in raw for token in (config['_reader_token'], config['_workbench_token'], config['_model_token'])):
            raise ValueError('invalid_reader_request')
    if service == 'model':
        try:
            model_request = json.loads(raw or b'')
        except (ValueError, UnicodeError):
            raise ValueError('invalid_model_request')
        if not isinstance(model_request, dict) or model_request.get('stream') is True or model_request.get('background') is True:
            raise ValueError('model_stream_not_supported')
        # Remote built-in tools other than MiMo web_search are not an approved
        # execution/egress channel. Function tool declarations are returned to
        # the locally sandboxed agent and have no server-side execution rights.
        declared_tools = model_request.get('tools', [])
        if not isinstance(declared_tools, list) or len(declared_tools) > 128:
            raise ValueError('model_tools_not_supported')
        for tool in declared_tools:
            if not isinstance(tool, dict) or tool.get('type') not in ('function', 'web_search'):
                raise ValueError('model_tools_not_supported')
            if tool.get('type') == 'web_search':
                maximum = tool.get('max_keyword')
                limit = tool.get('limit')
                if isinstance(maximum, bool) or not isinstance(maximum, int) or not 1 <= maximum <= 2 or isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 8:
                    raise ValueError('model_tools_not_supported')
    if service == 'reader-admin' and path == '/api/admin/digests':
        path = '/api/admin/digests/conditional'
    return upstream, method, path, headers, raw


def require_reader_unit(peer_pid):
    # The unit assignment comes from host systemd and the peer PID from the
    # kernel, never from guest-submitted role/context data.
    unit = 'reader-hermes-sandbox@reader-digest.service'
    result = subprocess.run(['/usr/bin/systemctl', 'show', unit, '--property=ActiveState', '--property=ControlGroup'], check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3, text=True)
    properties = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
    group = properties.get('ControlGroup', '')
    if properties.get('ActiveState') != 'active' or not group.startswith('/system.slice/') or '..' in group.split('/'):
        raise ValueError('reader_unit_unavailable')
    lines = Path('/proc/' + str(peer_pid) + '/cgroup').read_text(encoding='utf-8').splitlines()
    if '0::' + group not in lines:
        raise ValueError('reader_unit_required')


def reader_run_context(peer_pid):
    require_reader_unit(peer_pid)
    # Root-created context is mounted read-only into the attested unit. It is
    # identified using the peer's kernel PID, not fields supplied in a request.
    path = '/proc/' + str(peer_pid) + '/root/run/reader/context.json'
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_nlink != 1 or info.st_size > 8192:
            raise ValueError('invalid_reader_context')
        context = json.loads(os.read(fd, 8193))
    finally:
        os.close(fd)
    if not isinstance(context, dict) or context.get('role') != 'reader-digest':
        raise ValueError('invalid_reader_context')
    return bridge.identifier(context.get('runId'))


def save_reader_receipt(config, run_id, state):
    directory = os.open(config['reader_state_dir'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    name = hashlib.sha256(run_id.encode('utf-8')).hexdigest() + '.json'
    temporary = '.receipt-' + secrets.token_hex(16)
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
        try:
            raw = json.dumps({'version': 1, 'runId': run_id, **state}, ensure_ascii=True, separators=(',', ':')).encode('ascii')
            view = memoryview(raw)
            while view:
                count = os.write(fd, view)
                if count <= 0:
                    raise OSError('receipt_write_failed')
                view = view[count:]
            os.fsync(fd)
        finally:
            os.close(fd)
        os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass
        os.close(directory)


def persist_reader_state(config, run_id, state):
    try:
        save_reader_receipt(config, run_id, state)
    except Exception:
        state['state'] = 'unknown'
        raise


def reserved_reader_attempt(config, run_id):
    """A prior reservation is unknown after relay restart, never 'none'."""
    if 'reader_state_dir' not in config:
        return False
    directory = os.open(config['reader_state_dir'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        name = hashlib.sha256(run_id.encode('utf-8')).hexdigest() + '.reserved'
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory)
        except FileNotFoundError:
            return False
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > 128 or os.listxattr(fd):
                raise ValueError('invalid_reader_reservation')
            if os.read(fd, 129) != b'reader-run-reserved\n':
                raise ValueError('invalid_reader_reservation')
            return True
        finally:
            os.close(fd)
    finally:
        os.close(directory)


def controlled_reader(config, request, peer_pid):
    if 'reader_state_dir' not in config:
        raise ValueError('reader_service_disabled')
    run_id = reader_run_context(peer_pid)
    raw = base64.b64decode(request.get('body') or '', validate=True)
    payload = json.loads(raw)
    if not isinstance(payload, dict):
        raise ValueError('invalid_reader_request')
    with READER_LOCK:
        if len(READER_RUNS) >= 10000 and run_id not in READER_RUNS:
            # Never evict in-flight or unknown writes. Finished receipts remain
            # on disk; a later query for an evicted run is conservatively
            # unknown and must be reconciled, not automatically resumed.
            finished = next((key for key, entry in READER_RUNS.items() if entry.get('state') == 'finished'), None)
            if finished is None:
                raise ValueError('reader_run_capacity')
            del READER_RUNS[finished]
        action = payload.get('action') if request.get('path') == '/api/admin/runs' else 'digest'
        state = READER_RUNS.get(run_id)
        if action == 'start':
            if state is not None:
                raise ValueError('reader_run_already_attempted')
            # Reserve before contacting upstream. Ambiguous response or relay
            # restart must be reconciled rather than automatically retried.
            directory = os.open(config['reader_state_dir'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                name = hashlib.sha256(run_id.encode('utf-8')).hexdigest() + '.reserved'
                fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory)
                try:
                    os.write(fd, b'reader-run-reserved\n')
                    os.fsync(fd)
                finally:
                    os.close(fd)
                os.fsync(directory)
            finally:
                os.close(directory)
            READER_RUNS[run_id] = {'state': 'unknown'}
            persist_reader_state(config, run_id, READER_RUNS[run_id])
            result = forward(config, request, peer_pid)
            if result.get('status') == 200:
                receipt = json.loads(base64.b64decode(result['body'], validate=True))
                rid = receipt.get('run', {}).get('id')
                if isinstance(rid, int) and not isinstance(rid, bool) and rid > 0:
                    READER_RUNS[run_id] = {'state': 'running', 'id': rid, 'digests': []}
                    persist_reader_state(config, run_id, READER_RUNS[run_id])
            return result
        if not state or state.get('state') != 'running':
            raise ValueError('reader_run_not_active')
        if action == 'finish':
            if payload.get('id') != state['id']:
                raise ValueError('reader_run_id_mismatch')
            state['state'] = 'unknown'
            persist_reader_state(config, run_id, state)
            result = forward(config, request, peer_pid)
            if result.get('status') == 200:
                receipt = json.loads(base64.b64decode(result['body'], validate=True))
                saved = receipt.get('run', {})
                if saved.get('id') == state['id'] and saved.get('status') == payload.get('status'):
                    state['state'] = 'finished'
                    state['status'] = saved['status']
                    persist_reader_state(config, run_id, state)
            return result
        if action != 'digest':
            raise ValueError('invalid_reader_request')
        state['state'] = 'unknown'
        persist_reader_state(config, run_id, state)
        result = forward(config, request, peer_pid)
        if result.get('status') == 200:
            receipt = json.loads(base64.b64decode(result['body'], validate=True))
            did = receipt.get('digest_id')
            slug, date = receipt.get('topic_slug'), receipt.get('digest_date')
            if receipt.get('ok') is True and isinstance(did, int) and not isinstance(did, bool) and did > 0 and slug == payload.get('topic_slug') and date == payload.get('digest_date') and receipt.get('notified') is False:
                state['digests'].append({'digestId': did, 'topicSlug': slug, 'date': date})
                state['state'] = 'running'
                persist_reader_state(config, run_id, state)
        elif result.get('status') == 409:
            # Explicit conflict from the conditional endpoint means no insert.
            state['state'] = 'running'
            persist_reader_state(config, run_id, state)
        return result


def forward(config, request, peer_pid):
    if isinstance(request, dict) and request.get('service') == 'rss':
        return rss_relay.fetch(config, request)
    base, method, path, headers, body = validate_request(request, config, peer_pid)
    target = urllib.parse.urlsplit(base)
    if target.scheme == 'https':
        connection = http.client.HTTPSConnection(target.hostname, target.port, timeout=config['timeout_seconds'], context=ssl.create_default_context())
    elif target.scheme == 'http':
        connection = http.client.HTTPConnection(target.hostname, target.port, timeout=config['timeout_seconds'])
    else:
        raise ValueError('invalid_destination')
    try:
        deadline = time.monotonic() + config['timeout_seconds']
        connection.connect()
        connection.sock.settimeout(max(.001, deadline - time.monotonic()))
        connection.request(method, path, body=body, headers={**headers, 'Accept-Encoding': 'identity'})
        connection.sock.settimeout(max(.001, deadline - time.monotonic()))
        response = connection.getresponse()
        if 300 <= response.status < 400 or response.getheader('Content-Encoding', 'identity').lower() not in ('', 'identity'):
            raise ValueError('unsupported_response')
        length = response.getheader('Content-Length')
        if length and (not length.isdigit() or int(length) > MAX_REPLY):
            raise ValueError('response_too_large')
        chunks, total = [], 0
        while not response.isclosed():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError('upstream_timeout')
            connection.sock.settimeout(remaining)
            part = response.read1(min(65536, MAX_REPLY + 1 - total))
            if not part:
                break
            total += len(part)
            if total > MAX_REPLY:
                raise ValueError('response_too_large')
            chunks.append(part)
        raw = b''.join(chunks)
        if any(token.encode('utf-8') in raw for token in (config['_workbench_token'], config['_model_token'], config.get('_reader_token', '\x00'))):
            raise ValueError('sensitive_response')
        return {'status': response.status, 'contentType': response.getheader('Content-Type', ''), 'body': base64.b64encode(raw).decode('ascii')}
    finally:
        connection.close()


class Relay(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    allow_reuse_address = False
    def __init__(self, address, config):
        self.config = config
        super().__init__(address, Handler)


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        global ACTIVE
        if not LIMIT.acquire(blocking=False):
            return
        active = False
        try:
            self.request.settimeout(self.server.config['timeout_seconds'])
            peer_pid, uid, _gid = struct.unpack('3i', self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
            if uid not in (0, self.server.config['allowed_uid']):
                return
            size = struct.unpack('!I', receive_exact(self.request, 4))[0]
            if size < 1 or size > MAX_FRAME:
                return
            value = json.loads(receive_exact(self.request, size))
            if uid == 0:
                # Root-only status is observational; it cannot authorize work or
                # alter policy. A separate host monitor authenticates this peer.
                if not isinstance(value, dict) or set(value) != {'service', 'method', 'path', 'headers', 'body'} or value['service'] != 'control' or value['method'] != 'GET' or value['path'] != '/__reader/status' or value['body'] is not None or not isinstance(value['headers'], dict) or set(value['headers']) not in (set(), {'runId'}):
                    return
                run_id = bridge.identifier(value['headers']['runId']) if value['headers'] else None
                with ACTIVE_LOCK:
                    count = ACTIVE
                    states = {}
                    if count == 0:
                        # A Reader HTTP request holds READER_LOCK while waiting
                        # for its upstream. Never block this status endpoint
                        # behind an active request; an active count is already
                        # sufficient to reject a quiescence claim.
                        with READER_LOCK:
                            # Return only the requested run to bound the frame.
                            if run_id is not None and run_id in READER_RUNS:
                                states[run_id] = READER_RUNS[run_id]['state']
                            elif run_id is not None and reserved_reader_attempt(self.server.config, run_id):
                                states[run_id] = 'unknown'
                    observation = {'pid': os.getpid(), 'active': count, 'readerRuns': states}
                result = {'status': 200, 'contentType': 'application/json', 'body': base64.b64encode(json.dumps(observation, separators=(',', ':')).encode('ascii')).decode('ascii')}
            else:
                with ACTIVE_LOCK:
                    ACTIVE += 1
                    active = True
                try:
                    if isinstance(value, dict) and value.get('service') == 'reader-evidence':
                        if value != {'service': 'reader-evidence', 'method': 'GET', 'path': '/__reader/evidence', 'headers': {}, 'body': None}:
                            raise ValueError('invalid_reader_evidence')
                        run_id = reader_run_context(peer_pid)
                        with READER_LOCK:
                            evidence = READER_RUNS.get(run_id)
                            if evidence is None:
                                evidence = {'state': 'unknown' if reserved_reader_attempt(self.server.config, run_id) else 'none'}
                            result = {'status': 200, 'contentType': 'application/json', 'body': base64.b64encode(json.dumps(evidence, separators=(',', ':')).encode('ascii')).decode('ascii')}
                    elif isinstance(value, dict) and value.get('service') == 'reader-check-url':
                        reader_run_context(peer_pid)
                        result = rss_relay.check_url(self.server.config, value)
                    else:
                        result = controlled_reader(self.server.config, value, peer_pid) if isinstance(value, dict) and value.get('service') == 'reader-admin' else forward(self.server.config, value, peer_pid)
                except Exception:
                    result = {'error': 'relay_request_failed'}
            response = json.dumps(result, separators=(',', ':')).encode('ascii')
            if len(response) <= MAX_FRAME:
                self.request.sendall(struct.pack('!I', len(response)) + response)
        except Exception:
            pass
        finally:
            if active:
                with ACTIVE_LOCK:
                    ACTIVE -= 1
            LIMIT.release()


def main():
    parser = bridge.SafeParser(description=__doc__)
    parser.add_argument('--enable', action='store_true')
    parser.add_argument('--config')
    args = parser.parse_args()
    if not args.enable:
        print('{"status":"disabled","code":"relay_disabled"}')
        return 0
    if os.name != 'posix' or not hasattr(socket, 'SO_PEERCRED') or not args.config:
        return 1
    config = load_relay_config(args.config)
    # Refuse all pre-existing entries, including stale sockets and symlinks.
    if os.path.lexists(config['socket_path']):
        return 1
    previous_umask = os.umask(0o077)
    try:
        with Relay(config['socket_path'], config) as server:
            # Only the explicitly configured group can connect, then SO_PEERCRED
            # independently restricts requests to the one approved UID.
            os.chown(config['socket_path'], -1, config['allowed_gid'], follow_symlinks=False)
            os.chmod(config['socket_path'], 0o660, follow_symlinks=False)
            server.serve_forever()
    finally:
        os.umask(previous_umask)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
