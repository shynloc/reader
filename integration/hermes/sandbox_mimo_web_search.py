#!/usr/bin/env python3
"""Sandbox-only wrapper for the existing MiMo native web_search helper."""
from __future__ import annotations
import os
from pathlib import Path
import runpy
import stat
import sys
GATEWAY_HELPER = '/opt/reader-workbench/integration/hermes/sandbox_collect_feeds.py'

ORIGINAL = '/opt/reader-runtime/scripts/mimo_web_search.py'
PLACEHOLDER = 'reader-relay-placeholder'


def main():
    helper = runpy.run_path(GATEWAY_HELPER, run_name='reader_gateway_helper')
    gateway_port = helper.get('gateway_port')
    if not callable(gateway_port):
        raise ValueError('invalid_gateway_helper')
    port = gateway_port()
    original = Path(ORIGINAL)
    info = original.stat(follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022:
        raise ValueError('invalid_original_script')
    # These values exist only in the sandbox process and contain no credential.
    # The fixed host relay injects its independently protected model key.
    os.environ['XIAOMI_API_KEY'] = PLACEHOLDER
    os.environ['XIAOMI_BASE_URL'] = 'http://127.0.0.1:' + str(port)
    for key in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'):
        os.environ.pop(key, None)
    namespace = runpy.run_path(str(original), run_name='reader_sandbox_mimo_search')
    main_function = namespace.get('main')
    if not callable(main_function):
        raise ValueError('invalid_original_script')
    return main_function()


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
