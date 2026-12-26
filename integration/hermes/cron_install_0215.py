#!/usr/bin/env python3
"""Plan or explicitly install *paused*, local-only Hermes cron jobs.

No job is created without --install-disabled. Execution must occur only in a
separately approved deployment, as the actual Hermes scheduler identity. The
three trigger scripts contain no credentials and cannot start an agent unless
the independently provisioned root launcher accepts the actual ledger owner.
"""
from __future__ import annotations
import json
import os
from pathlib import Path
import sys
import sandbox_host_monitor as monitor

ROLES = ('reader-digest', 'content-ops', 'x-ops')


def deny():
    raise RuntimeError('cron_plan_unavailable')


def read_configuration(path):
    value = monitor.read_json(path)
    fields = {'format', 'schedulerUid', 'hermesHome', 'sourceRoot', 'sourceTreeSha256', 'roles'}
    if not isinstance(value, dict) or set(value) != fields or value['format'] != 'reader-hermes-cron-plan/1' or isinstance(value['schedulerUid'], bool) or not isinstance(value['schedulerUid'], int) or value['schedulerUid'] < 0 or not isinstance(value['sourceTreeSha256'], str) or not monitor.HASH.fullmatch(value['sourceTreeSha256']) or not isinstance(value['roles'], dict) or set(value['roles']) != set(ROLES):
        deny()
    for field in ('hermesHome', 'sourceRoot'):
        path = Path(value[field])
        if not path.is_absolute() or str(path.resolve(strict=True)) != str(path):
            deny()
    for role, entry in value['roles'].items():
        if not isinstance(entry, dict) or set(entry) != {'schedule', 'triggerSha256'} or not isinstance(entry['schedule'], str) or not 1 <= len(entry['schedule']) <= 120 or any(ord(c) < 32 for c in entry['schedule']) or not isinstance(entry['triggerSha256'], str) or not monitor.HASH.fullmatch(entry['triggerSha256']):
            deny()
    return value


def plan(value):
    return {'format': 'reader-hermes-cron-plan/1', 'enabled': False, 'delivery': 'local', 'jobs': [{'role': role, 'name': 'Reader Workbench · ' + role, 'schedule': value['roles'][role]['schedule'], 'script': 'reader-hermes-' + role + '.py', 'noAgent': True, 'enabledToolsets': ['terminal', 'file', 'no_mcp']} for role in ROLES]}


def install(value):
    if os.geteuid() != value['schedulerUid'] or monitor.tree_digest(Path(value['sourceRoot'])) != value['sourceTreeSha256']:
        deny()
    sys.path.insert(0, value['sourceRoot'])
    from hermes_constants import get_hermes_home
    from cron.jobs import create_job, load_jobs, parse_schedule
    if str(Path(get_hermes_home()).resolve(strict=True)) != value['hermesHome']:
        deny()
    existing = load_jobs()
    if not isinstance(existing, list):
        deny()
    # Check every role before creating the first job. A malformed later role
    # should not leave an avoidable partial installation. The upstream API
    # creates jobs separately, so this cannot make the operation atomic.
    prepared = []
    for row in plan(value)['jobs']:
        role = row['role']
        script = Path(value['hermesHome']) / 'scripts' / row['script']
        if monitor.digest_file(script) != value['roles'][role]['triggerSha256']:
            deny()
        matches = [job for job in existing if isinstance(job, dict) and job.get('name') == row['name']]
        if len(matches) > 1:
            deny()
        expected_schedule = parse_schedule(row['schedule'])
        if matches:
            job = matches[0]
            if job.get('script') != row['script'] or job.get('schedule') != expected_schedule or job.get('enabled') is not False or job.get('state') != 'paused' or job.get('no_agent') is not True or job.get('deliver') != 'local' or job.get('failure_deliver') != 'local' or job.get('origin') is not None or job.get('enabled_toolsets') != row['enabledToolsets']:
                deny()
            if not isinstance(job.get('id'), str) or not monitor.ID.fullmatch(job['id']):
                deny()
        prepared.append((row, matches[0] if matches else None))

    results = []
    for row, job in prepared:
        role = row['role']
        if job is None:
            job = create_job(prompt='', schedule=row['schedule'], name=row['name'], script=row['script'], no_agent=True, deliver='local', failure_deliver='local', origin=None, enabled_toolsets=row['enabledToolsets'], paused=True, paused_reason='Awaiting reviewed workbench deployment')
            existing.append(job)
        if not isinstance(job.get('id'), str) or not monitor.ID.fullmatch(job['id']):
            deny()
        results.append({'role': role, 'jobId': job['id'], 'enabled': False})
    return {'format': 'reader-hermes-cron-install/1', 'jobs': results}


def main():
    if len(sys.argv) not in (3, 4) or sys.argv[1] not in ('--plan', '--install-disabled') or sys.argv[2] != '--config' or len(sys.argv) != 4:
        return 1
    value = read_configuration(sys.argv[3])
    output = plan(value) if sys.argv[1] == '--plan' else install(value)
    print(json.dumps(output, ensure_ascii=True, separators=(',', ':')))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        # Avoid printing task text, paths, configuration, or exception details.
        sys.exit(1)
