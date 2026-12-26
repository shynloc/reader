"""Host-side, allowlisted RSS retrieval for the Hermes fixed egress relay.

No network operation occurs on import. This is not a sandbox or an approval to
start the relay. The configured sources document is the sole URL authority.
"""
from __future__ import annotations
import base64
import concurrent.futures
import http.client
import ipaddress
import json
import os
from pathlib import Path
import socket
import ssl
import stat
import threading
import time
import urllib.parse

MAX_FEEDS = 500
MAX_CONFIG = 1_000_000
MAX_RESPONSE = 2_000_000
DNS_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix='reader-rss-dns')
DNS_LIMIT = threading.BoundedSemaphore(4)


def _safe_file(path):
    candidate = Path(path)
    if not candidate.is_absolute() or str(candidate.resolve(strict=True)) != str(candidate):
        raise ValueError('unsafe_feeds_file')
    for ancestor in [candidate.parent, *candidate.parent.parents]:
        info = ancestor.stat(follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022:
            raise ValueError('unsafe_feeds_file')
    fd = os.open(candidate, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022 or info.st_nlink != 1 or info.st_size > MAX_CONFIG or os.listxattr(fd):
            raise ValueError('unsafe_feeds_file')
        chunks = bytearray()
        while len(chunks) <= MAX_CONFIG:
            part = os.read(fd, min(65536, MAX_CONFIG + 1 - len(chunks)))
            if not part:
                break
            chunks.extend(part)
        if len(chunks) > MAX_CONFIG:
            raise ValueError('unsafe_feeds_file')
        return json.loads(bytes(chunks).decode('utf-8'))
    finally:
        os.close(fd)


def parse_feed_url(value):
    if not isinstance(value, str) or not value or len(value) > 4000 or any(ord(c) <= 32 or ord(c) == 127 for c in value) or '\\' in value:
        raise ValueError('invalid_feed_url')
    u = urllib.parse.urlsplit(value)
    if u.scheme not in ('http', 'https') or not u.hostname or u.username is not None or u.password is not None or u.fragment:
        raise ValueError('invalid_feed_url')
    if u.port not in (None, 80 if u.scheme == 'http' else 443):
        raise ValueError('invalid_feed_url')
    host = u.hostname.encode('idna').decode('ascii').lower()
    if not host or host.endswith('.') or '%' in host:
        raise ValueError('invalid_feed_url')
    try:
        if not ipaddress.ip_address(host).is_global:
            raise ValueError('invalid_feed_url')
    except ValueError as exc:
        if str(exc) == 'invalid_feed_url':
            raise
        if host == 'localhost' or host.endswith('.localhost') or host.endswith('.local'):
            raise ValueError('invalid_feed_url')
    return u, host


def load_feed_urls(path):
    if not path:
        return frozenset()
    value = _safe_file(path)
    feeds = value.get('feeds') if isinstance(value, dict) else None
    if not isinstance(feeds, list) or len(feeds) > MAX_FEEDS:
        raise ValueError('invalid_feeds_file')
    result = set()
    for feed in feeds:
        if not isinstance(feed, dict):
            raise ValueError('invalid_feeds_file')
        raw = feed.get('url')
        if not raw:
            continue
        parse_feed_url(raw)
        result.add(raw)
    return frozenset(result)


def load_source_domains(path):
    if not path:
        return frozenset()
    value = _safe_file(path)
    domains = value.get('allowlist_domains') if isinstance(value, dict) else None
    if not isinstance(domains, list) or len(domains) > 500:
        raise ValueError('invalid_source_domains')
    result = set()
    for domain in domains:
        if not isinstance(domain, str) or not domain or len(domain) > 253 or domain != domain.lower() or not all(part and part.replace('-', '').isalnum() and part.isascii() for part in domain.split('.')):
            raise ValueError('invalid_source_domains')
        result.add(domain)
    return frozenset(result)


def check_url(config, request):
    if request != {'service': 'reader-check-url', 'method': 'POST', 'path': '/__reader/check-url', 'headers': {'Content-Type': 'application/json'}, 'body': request.get('body')} or not isinstance(request.get('body'), str):
        raise ValueError('invalid_url_check')
    raw = base64.b64decode(request['body'], validate=True)
    if len(raw) > 8192:
        raise ValueError('invalid_url_check')
    value = json.loads(raw)
    if not isinstance(value, dict) or set(value) != {'url'}:
        raise ValueError('invalid_url_check')
    url = value['url']
    deadline = time.monotonic() + min(config['timeout_seconds'], 15)
    for hop in range(4):
        parsed, host = parse_feed_url(url)
        if any(token and token in url for token in (config.get('_reader_token'), config.get('_workbench_token'), config.get('_model_token'))):
            raise ValueError('credential_in_url')
        if not any(host == domain or host.endswith('.' + domain) for domain in config.get('_source_domains', frozenset())):
            raise ValueError('source_domain_not_approved')
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError('url_check_timeout')
        port = parsed.port or (443 if parsed.scheme == 'https' else 80)
        conn = _PinnedConnection(host, port, remaining, parsed.scheme == 'https')
        path = urllib.parse.urlunsplit(('', '', parsed.path or '/', parsed.query, ''))
        try:
            conn.connect()
            conn.sock.settimeout(max(.001, deadline - time.monotonic()))
            conn.request('HEAD', path, headers={'Host': host, 'Accept-Encoding': 'identity', 'User-Agent': 'ChaoXiReader/1.1'})
            response = conn.getresponse()
            status = response.status
            if status in (301, 302, 303, 307, 308):
                location = response.getheader('Location')
                if not location or hop == 3:
                    raise ValueError('url_redirect_unavailable')
                url = urllib.parse.urljoin(url, location)
                continue
            if not 200 <= status < 300:
                raise ValueError('url_check_failed')
            result = json.dumps({'status': status, 'url': url}, ensure_ascii=True, separators=(',', ':')).encode('ascii')
            return {'status': 200, 'contentType': 'application/json', 'body': base64.b64encode(result).decode('ascii')}
        finally:
            conn.close()
    raise ValueError('url_check_failed')


def _address(host, port, timeout):
    if not DNS_LIMIT.acquire(blocking=False):
        raise ValueError('feed_dns_busy')
    try:
        future = DNS_POOL.submit(socket.getaddrinfo, host, port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
    except BaseException:
        DNS_LIMIT.release()
        raise
    # A timed-out resolver may not be cancellable; keep its slot until it exits.
    future.add_done_callback(lambda _future: DNS_LIMIT.release())
    try:
        records = future.result(timeout=min(timeout, 10))
    except concurrent.futures.TimeoutError:
        raise ValueError('feed_dns_timeout')
    addresses = []
    for family, kind, protocol, _canonical, sockaddr in records:
        address = ipaddress.ip_address(sockaddr[0])
        if not address.is_global:
            raise ValueError('feed_address_not_public')
        if (family, kind, protocol, sockaddr) not in addresses:
            addresses.append((family, kind, protocol, sockaddr))
    if not addresses:
        raise ValueError('feed_address_unavailable')
    return addresses


class _PinnedConnection(http.client.HTTPConnection):
    def __init__(self, host, port, timeout, secure):
        super().__init__(host, port, timeout=timeout)
        self._secure = secure
        self._resolved = _address(host, port, timeout)

    def connect(self):
        last = None
        for family, kind, protocol, sockaddr in self._resolved:
            sock = socket.socket(family, kind, protocol)
            try:
                sock.settimeout(self.timeout)
                sock.connect(sockaddr)
                if self._secure:
                    sock = ssl.create_default_context().wrap_socket(sock, server_hostname=self.host)
                self.sock = sock
                return
            except Exception as exc:
                sock.close()
                last = exc
        raise OSError('feed_connect_failed') from last


def fetch(config, request):
    if not isinstance(request, dict) or set(request) != {'service', 'method', 'path', 'headers', 'body'} or request['service'] != 'rss' or request['method'] != 'POST' or request['path'] != '/__reader/rss':
        raise ValueError('invalid_feed_request')
    if request['headers'] != {'Content-Type': 'application/json'} or not isinstance(request['body'], str):
        raise ValueError('invalid_feed_request')
    raw = base64.b64decode(request['body'], validate=True)
    if len(raw) > 8192:
        raise ValueError('invalid_feed_request')
    value = json.loads(raw.decode('utf-8'))
    if not isinstance(value, dict) or set(value) != {'url'} or value['url'] not in config.get('_rss_urls', frozenset()):
        raise ValueError('feed_not_approved')
    parsed, host = parse_feed_url(value['url'])
    port = parsed.port or (443 if parsed.scheme == 'https' else 80)
    deadline = time.monotonic() + config['timeout_seconds']
    conn = _PinnedConnection(host, port, config['timeout_seconds'], parsed.scheme == 'https')
    path = urllib.parse.urlunsplit(('', '', parsed.path or '/', parsed.query, ''))
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError('feed_timeout')
        conn.timeout = remaining
        conn.connect()
        conn.sock.settimeout(max(.001, deadline - time.monotonic()))
        conn.request('GET', path, headers={'Host': host, 'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*', 'Accept-Encoding': 'identity', 'User-Agent': 'Mozilla/5.0 (compatible; ChaoXiReader/1.1; +https://reader.jintao.co.uk)'})
        response = conn.getresponse()
        if response.status != 200 or response.getheader('Content-Encoding', 'identity').lower() not in ('', 'identity'):
            raise ValueError('feed_fetch_failed')
        length = response.getheader('Content-Length')
        if length and (not length.isdigit() or int(length) > MAX_RESPONSE):
            raise ValueError('feed_too_large')
        chunks = bytearray()
        while len(chunks) <= MAX_RESPONSE:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError('feed_timeout')
            conn.sock.settimeout(remaining)
            block = response.read1(min(65536, MAX_RESPONSE + 1 - len(chunks)))
            if not block:
                break
            chunks.extend(block)
        if len(chunks) > MAX_RESPONSE:
            raise ValueError('feed_too_large')
        for key in ('_workbench_token', '_model_token', '_reader_token'):
            token = config.get(key)
            if token and token.encode('utf-8') in chunks:
                raise ValueError('sensitive_response')
        content_type = response.getheader('Content-Type', 'application/xml')
        if '\r' in content_type or '\n' in content_type or len(content_type) > 200:
            content_type = 'application/xml'
        return {'status': 200, 'contentType': content_type, 'body': base64.b64encode(bytes(chunks)).decode('ascii')}
    finally:
        conn.close()
