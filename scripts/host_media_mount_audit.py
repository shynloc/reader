#!/usr/bin/python3 -I
"""Read-only audit of Docker mounts of the single reviewed media volume.

No action, lease or production gate is granted. Host root, kernel and the
Docker daemon are trusted. This bounded double scan cannot prove that a new
container, an external mount or an already-open file will stay quiescent.
"""
import json
import os
import re
import stat

import host_docker_runner_binding as docker
import host_hba_backup as backup
import host_production_runner as runner
import host_release_peer as peer

_ID = re.compile(r'^[a-f0-9]{64}$')


class MediaMountAuditError(RuntimeError):
    pass


def _fail():
    raise MediaMountAuditError('Reviewed Docker media mounts unavailable or changed.')


def _inspect(config, media_path):
    raw = docker._exec(['container', 'ls', '--all', '--no-trunc', '--quiet'])
    ids = sorted(raw.splitlines())
    if len(ids) > 4096 or len(ids) != len(set(ids)) or any(not _ID.fullmatch(item) for item in ids): _fail()
    if config['runnerId'] not in ids: _fail()
    observed = []
    fmt = '{{json .Id}}\t{{json .Name}}\t{{json .Image}}\t{{json .State.Running}}\t{{json .State.Pid}}\t{{json .HostConfig.RestartPolicy.Name}}\t{{json .Mounts}}'
    for identifier in ids:
        parts = docker._exec(['container','inspect','--format',fmt,identifier]).rstrip('\n').split('\t')
        if len(parts) != 7: _fail()
        actual, name, image, running, pid, restart, mounts = [json.loads(part) for part in parts]
        if actual != identifier or type(name) is not str or type(image) is not str or type(running) is not bool or type(pid) is not int or type(restart) is not str or type(mounts) is not list: _fail()
        if identifier == config['runnerId'] and (name != '/' + config['runnerName'] or image != config['runnerImage'] or (running and pid <= 1) or (not running and pid != 0)): _fail()
        for mount in mounts:
            if type(mount) is not dict or type(mount.get('Type')) is not str or type(mount.get('Destination')) is not str: _fail()
            source = mount.get('Source')
            if mount.get('Type') == 'tmpfs' and source in ('', None): continue
            if type(source) is not str or not os.path.isabs(source) or os.path.normpath(source) != source: _fail()
            resolved = os.path.realpath(source)
            named = mount.get('Type') == 'volume' and mount.get('Name') == config['mediaVolume']
            alias = config['format'] == 'reader-production-runner/4' and mount.get('Type') == 'bind' and source == runner._MEDIA_WRITE_ALIAS
            protected = (media_path, runner._MEDIA_WRITE_ALIAS) if config['format'] == 'reader-production-runner/4' else (media_path,)
            overlap = any(candidate == target or candidate.startswith(target + '/') or target.startswith(candidate.rstrip('/') + '/') for candidate in (source,resolved) for target in protected)
            if not named and not overlap: continue
            if (identifier == config['runnerId'] and (named and source == media_path and config['format'] != 'reader-production-runner/4' or alias)
                    and mount['Destination'] == '/app/var/media' and mount.get('RW') is True):
                observed.append((identifier, running, restart, 'reviewed-runner', pid, str(peer._start_ticks(pid)) if running else ''))
            else:
                # Stopped attachments can restart later, so they must be
                # explicitly held stopped with restart policy disabled.
                if running or restart != 'no': _fail()
                observed.append((identifier, running, restart, 'stopped-other', 0, ''))
    owned = [item for item in observed if item[3] == 'reviewed-runner']
    if len(owned) != 1 or owned[0][2] != 'no': _fail()
    return observed


def inspect_reviewed_media_mounts(require_alias_ready=False):
    """Compare two Docker snapshots, with no externally supplied path/policy."""
    try:
        config, config_hash, writer_policy, writer_hash = runner._config()
        path = json.loads(docker._exec(['volume','inspect','--format','{{json .Mountpoint}}',config['mediaVolume']]).strip())
        expected = '/var/lib/docker/volumes/' + config['mediaVolume'] + '/_data'
        if path != expected or os.path.realpath(path) != path: _fail()
        if type(require_alias_ready) is not bool: _fail()
        if config['format'] == 'reader-production-runner/4' and require_alias_ready:
            alias = runner._MEDIA_WRITE_ALIAS
            import host_media_quarantine
            parent_fd = host_media_quarantine._open_root_controlled_path(os.path.dirname(alias))
            try:
                parent = os.fstat(parent_fd)
                linked = os.stat(os.path.dirname(alias), follow_symlinks=False)
                if (parent.st_uid != 0 or parent.st_gid != 0 or stat.S_IMODE(parent.st_mode) != 0o700
                        or not backup._known_xattrs(parent_fd) or (parent.st_dev, parent.st_ino) != (linked.st_dev, linked.st_ino)): _fail()
            finally:
                os.close(parent_fd)
            original, actual = os.stat(path, follow_symlinks=False), os.stat(alias, follow_symlinks=False)
            if (os.path.realpath(alias) != alias or (original.st_dev, original.st_ino) != (actual.st_dev, actual.st_ino)
                    or not os.statvfs(path).f_flag & os.ST_RDONLY or os.statvfs(alias).f_flag & os.ST_RDONLY): _fail()
        before = _inspect(config, path)
        after = _inspect(config, path)
        current = runner._config()
        if before != after or current != (config, config_hash, writer_policy, writer_hash): _fail()
        reviewed = next(item for item in before if item[3] == 'reviewed-runner')
        return {'format':'reader-host-media-mount-audit/1','generation':config['generation'],
                'runnerPolicySha256':config_hash,'writerPolicySha256':writer_hash,
                'runnerRunning':reviewed[1], 'runnerPid':reviewed[4], 'runnerStartTicks':reviewed[5],
                'stoppedOtherContainers':sum(item[3] == 'stopped-other' for item in before),
                'dockerMountsObserved':True,'externalMountsVerified':False,'openFilesVerified':False,
                'continuousFenceVerified':False,'gateOpened':False,'mayCommit':False}
    except Exception:
        raise MediaMountAuditError('Reviewed Docker media mounts unavailable or changed.') from None
