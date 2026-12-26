#!/usr/bin/env python3
"""Hermes 0.21.5 adapter; blocked until an independent sandbox is wired.

Protocol: reader-hermes-adapter/1 JSON request on stdin, one JSON response on
stdout. This source does not grant sandbox capability or install a cron task.
"""
from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path
import sys

ROLES = {'reader-digest', 'content-ops', 'x-ops'}
PROTOCOL = 'reader-hermes-adapter/1'


# Pin imports to the read-only workbench tree, not the /proc/self/fd launch path.
sys.path.insert(0, '/opt/reader-workbench/integration/hermes')
from sandbox_capability_client import SandboxUnavailable, open_sandbox


def open_trusted_sandbox(request):
    """Require a live, independently authenticated host monitor capability."""
    return open_sandbox(request)


def unknown(role, run_id):
    return {'protocol': PROTOCOL, 'role': role, 'runId': run_id, 'status': 'unknown', 'outputs': []}


def force_non_streaming_cron_agent(scheduler):
    """Confine the v0.21.5 main cron agent to the relay's non-streaming API.

    This changes only the adapter process, not the user's Hermes config. The
    upstream constructor and attribute are private version-specific interfaces;
    refuse an incompatible implementation rather than assuming a setting works.
    Other/auxiliary API callers are not controlled here and the relay still
    rejects any streaming or unsupported provider request.
    """
    original = getattr(scheduler, '_construct_cron_agent', None)
    if not callable(original):
        raise RuntimeError('incompatible_hermes_constructor')

    def construct(*args, **kwargs):
        agent = original(*args, **kwargs)
        if type(getattr(agent, '_disable_streaming', None)) is not bool:
            raise RuntimeError('incompatible_hermes_streaming')
        agent._disable_streaming = True
        if agent._disable_streaming is not True:
            raise RuntimeError('incompatible_hermes_streaming')
        return agent

    scheduler._construct_cron_agent = construct


def main():
    request = json.load(sys.stdin)
    allowed = {'protocol', 'role', 'jobId', 'runId', 'workdir', 'bridgeConfig', 'enabledToolsets', 'reportPolicy', 'prompt'}
    if not isinstance(request, dict) or set(request) != allowed or request.get('protocol') != PROTOCOL or request.get('role') not in ROLES or request.get('enabledToolsets') != ['terminal', 'file', 'no_mcp'] or request.get('reportPolicy') != 'supervisor':
        raise ValueError('invalid_request')
    role, run_id = request['role'], request['runId']
    if not all(isinstance(request.get(field), str) and request[field] for field in ('jobId', 'runId', 'workdir', 'bridgeConfig', 'prompt')):
        raise ValueError('invalid_request')
    if not Path(request['workdir']).is_absolute() or not Path(request['bridgeConfig']).is_absolute():
        raise ValueError('invalid_request')

    # This precedes importing or running Hermes or reading credentials.
    try:
        sandbox = open_trusted_sandbox(request)
    except SandboxUnavailable:
        return {'protocol': PROTOCOL, 'role': role, 'runId': run_id, 'status': 'blocked', 'outputs': []}

    try:
        # Official 0.21.5 uses the date tag v2026.9.24; the live checkout still
        # requires version and source verification at deployment.
        import hermes_cli
        if getattr(hermes_cli, '__version__', None) != '0.21.5':
            return unknown(role, run_id)
        from cron import scheduler
        force_non_streaming_cron_agent(scheduler)
        # run_job returns data; scheduler delivery is a separate operation.
        scheduler._resolve_delivery_target = lambda _job: None
        prompt = request['prompt'] + '''\n\n仅返回一个 JSON 对象，不要使用代码围栏；必须包含 protocol、role、runId、status、outputs，输出标识和修订必须来自已保存的真实工作台记录。不要调用 report（由监督器处理），不要启动后台或远程任务，不发送消息，不公开发布。'''
        job = {'id': request['jobId'], 'name': 'Reader ' + role, 'prompt': prompt,
               'workdir': request['workdir'], 'enabled_toolsets': ['terminal', 'file', 'no_mcp'],
               'deliver': 'local', 'no_agent': False}
        os.environ['HERMES_CRON_TIMEOUT'] = '0'
        # stdout/stderr belong to the supervisor protocol, not model logs.
        with open(os.devnull, 'w', encoding='utf-8') as null, contextlib.redirect_stdout(null), contextlib.redirect_stderr(null):
            ok, _document, response, _error = scheduler.run_job(job, execution_id=run_id)
        if not ok or not isinstance(response, str):
            return unknown(role, run_id)
        value = json.loads(response)
        if not isinstance(value, dict) or set(value) != {'protocol', 'role', 'runId', 'status', 'outputs'} or value.get('protocol') != PROTOCOL or value.get('role') != role or value.get('runId') != run_id:
            return unknown(role, run_id)
        # The independent sandbox must prove all local/remote work is contained
        # and quiescent; run_job's success alone cannot establish that property.
        if not sandbox.assert_quiescent():
            return unknown(role, run_id)
        return value
    except Exception:
        return unknown(role, run_id)
    finally:
        sandbox.close()


if __name__ == '__main__':
    try:
        result = main()
        sys.stdout.write(json.dumps(result, ensure_ascii=True, separators=(',', ':')) + '\n')
    except Exception:
        # No input, prompt, exception or credentials are emitted on failure.
        sys.exit(1)
