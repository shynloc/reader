#!/usr/bin/python3 -I
"""Fixed host entrypoint for status-only service and stop-only recovery."""
import json
import os
import stat
import sys


def _trusted_path():
    def label_ok(path):
        names = set(os.listxattr(path))
        if not names <= {'security.selinux'}:
            return False
        if names:
            label = os.getxattr(path, 'security.selinux')
            body = label[:-1] if label.endswith(b'\x00') else label
            if not body or len(label) > 4096 or any(byte < 0x20 or byte > 0x7e for byte in body):
                return False
        return True
    for path in ('/', '/usr', '/usr/local', '/usr/local/lib', '/usr/local/lib/reader-workbench'):
        item = os.lstat(path)
        if (not stat.S_ISDIR(item.st_mode) or stat.S_ISLNK(item.st_mode) or item.st_uid != 0
                or item.st_gid != 0 or item.st_mode & 0o7022 or not label_ok(path)):
            raise RuntimeError('untrusted installation')
    # Installed source modules are part of the trusted, root-controlled host
    # artifact; code and transitive dependencies are pinned by deployment policy.
    sys.path.insert(0, '/usr/local/lib/reader-workbench')


def main():
    if sys.argv[1:] not in (['--serve'], ['--cleanup'], ['--sign-media-attestation'], ['--observe-clone-identities'], ['--launch']):
        raise RuntimeError('invalid command')
    _trusted_path()
    if sys.argv[1] == '--observe-clone-identities':
        import host_clone_identity
        print(json.dumps(host_clone_identity.observe_clone_identities(), separators=(',', ':')))
        return
    if sys.argv[1] == '--launch':
        import host_production_runner
        result = host_production_runner.launch_fixed_production_runner()
        print(json.dumps(result, separators=(',', ':')))
        return
    if sys.argv[1] == '--sign-media-attestation':
        import host_media_attestation
        result = host_media_attestation.sign_reviewed_media_attestation()
        print(json.dumps(result, separators=(',', ':')))
        return
    import host_release_service
    if sys.argv[1] == '--serve':
        result = host_release_service.serve_status_runner()
    else:
        host_release_service.cleanup_dormant_runner()
        result = {'status': 'runner_stopped_or_absent', 'mayCommit': False, 'mayRelease': False}
    print(json.dumps(result, separators=(',', ':')))


if __name__ == '__main__':
    try:
        _trusted_path()
        import host_retirement_control
        with host_retirement_control.Guard(): main()
    except Exception:
        print('{"ok":false,"code":"host_status_service_unavailable","mayCommit":false,"mayRelease":false}', file=sys.stderr)
        sys.exit(1)
