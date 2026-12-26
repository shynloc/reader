#!/usr/bin/python3 -I
"""Fixed isolated-mode entry for source freeze and fresh media provisioning."""
import json
import os
import stat
import sys

sys.dont_write_bytecode=True


def _trusted_path():
    root='/usr/local/lib/reader-workbench'
    for path in ('/','/usr','/usr/local','/usr/local/lib',root):
        st=os.lstat(path)
        if (not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode) or st.st_uid!=0 or st.st_gid!=0
                or st.st_mode & 0o7022): raise RuntimeError('untrusted installation')
        names=set(os.listxattr(path))
        if not names <= {'security.selinux'}: raise RuntimeError('untrusted installation')
        if names:
            label=os.getxattr(path,'security.selinux'); body=label[:-1] if label.endswith(b'\x00') else label
            if not body or len(label)>4096 or any(byte<0x20 or byte>0x7e for byte in body): raise RuntimeError('untrusted installation')
    names=[name for name in os.listdir(root) if name.endswith('.py')]
    if len(names)>200 or 'host_reader_source_entry.py' not in names: raise RuntimeError('untrusted installation')
    for name in names:
        st=os.lstat(root+'/'+name)
        if (not name.startswith('host_') or not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode)
                or st.st_uid!=0 or st.st_gid!=0 or st.st_nlink!=1 or st.st_mode & 0o022): raise RuntimeError('untrusted installation')
    cache=root+'/__pycache__'
    if os.path.lexists(cache):
        st=os.lstat(cache)
        if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode) or st.st_uid!=0 or st.st_gid!=0 or st.st_mode & 0o022: raise RuntimeError('untrusted installation')
        for name in os.listdir(cache):
            entry=os.lstat(cache+'/'+name)
            if not stat.S_ISREG(entry.st_mode) or stat.S_ISLNK(entry.st_mode) or entry.st_uid!=0 or entry.st_gid!=0 or entry.st_nlink!=1 or entry.st_mode & 0o022: raise RuntimeError('untrusted installation')
    sys.path.insert(0,root)


def main():
    if not (sys.argv[1:] in (['--serve'],['--create-fresh-media'],['--preflight-isolated-media'],['--create-reviewed-pg'],['--import-reviewed-pg'],['--observe-postclone'],['--observe-restart-window'],['--hold-restart-window'],['--restore-restart-window'],['--create-maintenance-genesis'],['--retire-unused-approvals'],['--release-source'],['--execute-early-recovery']) or len(sys.argv)==5 and (sys.argv[1]=='--observe-early-recovery' or sys.argv[1]=='--observe-source-release' and sys.argv[4]=='--operator-confirmed')): raise RuntimeError('invalid command')
    _trusted_path()
    if sys.argv[1] in ('--execute-early-recovery','--observe-early-recovery'):
        import host_early_recovery
        result=host_early_recovery.execute() if sys.argv[1]=='--execute-early-recovery' else host_early_recovery.observe(sys.argv[2],sys.argv[3],sys.argv[4])
        print(json.dumps(result,sort_keys=True))
    elif sys.argv[1] in ('--release-source','--observe-source-release'):
        import host_source_release
        result=(host_source_release.execute() if sys.argv[1]=='--release-source' else
                host_source_release.observe_candidate(sys.argv[2],sys.argv[3],True))
        print(json.dumps(result,sort_keys=True))
    elif sys.argv[1]=='--serve':
        import host_reader_source_freeze
        host_reader_source_freeze.serve_reader_source_freeze()
    elif sys.argv[1]=='--retire-unused-approvals':
        import host_preholder_approvals
        print(json.dumps(host_preholder_approvals.retire(),sort_keys=True))
    elif sys.argv[1]=='--create-maintenance-genesis':
        import host_maintenance_genesis
        print(json.dumps(host_maintenance_genesis.create(),sort_keys=True))
    elif sys.argv[1] in ('--observe-restart-window','--hold-restart-window','--restore-restart-window'):
        import host_reader_restart_window as restart
        result=restart.observe() if sys.argv[1]=='--observe-restart-window' else restart.hold() if sys.argv[1]=='--hold-restart-window' else restart.restore()
        print(json.dumps(result,sort_keys=True))
    elif sys.argv[1]=='--observe-postclone':
        import host_postclone_observer
        print(json.dumps(host_postclone_observer.observe(),sort_keys=True))
    elif sys.argv[1]=='--create-fresh-media':
        import host_fresh_media_volume
        print(json.dumps(host_fresh_media_volume.create_reviewed_fresh_media_volume(),sort_keys=True))
    elif sys.argv[1]=='--preflight-isolated-media':
        import host_fresh_media_volume
        print(json.dumps(host_fresh_media_volume.preflight_isolated_media(),sort_keys=True))
    else:
        import host_clone_pg_import
        result=(host_clone_pg_import.create_reviewed_reader_clone() if sys.argv[1]=='--create-reviewed-pg'
                else host_clone_pg_import.import_reviewed_reader_dump())
        print(json.dumps(result,sort_keys=True))


if __name__=='__main__':
    try:
        _trusted_path()
        import host_retirement_control
        args=sys.argv[1:]
        if args==['--provision-retirement-control']:
            host_retirement_control.provision()
            print(json.dumps({'format':'reader-retirement-control-provisioned/1'}))
        elif args in (['--prepare-retirement'],['--finalize-retirement']) or len(args)==2 and args[0]=='--observe-retirement':
            import host_retirement_window as retirement
            result=retirement.prepare() if args[0]=='--prepare-retirement' else retirement.finalize() if args[0]=='--finalize-retirement' else retirement.observe(args[1])
            print(json.dumps(result,sort_keys=True))
        else:
            with host_retirement_control.Guard(): main()
    except Exception:
        sys.stderr.write('Reviewed source operation refused; retained state requires review.\n'); sys.exit(1)
