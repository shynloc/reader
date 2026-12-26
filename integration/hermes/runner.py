#!/usr/bin/env python3
"""Opt-in local Hermes workflow runner; no scheduler or model adapter is installed."""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time

import client as bridge

class RunnerError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


class PrivateDirectory:
    """Hold each ancestor open and check both the descriptor and its name.

    Root and the current UID are trusted; other principals must not be able to
    rename an ancestor. Root-owned sticky directories (such as /tmp) are safe
    only for entries owned by root or this UID, as checked at every level.
    """
    def __init__(self, entries):
        self.entries = entries

    @property
    def fd(self):
        return self.entries[-1][1]

    def verify(self):
        for index, (name, fd) in enumerate(self.entries):
            info = os.fstat(fd)
            named = os.stat('/', follow_symlinks=False) if index == 0 else os.stat(name, dir_fd=self.entries[index-1][1], follow_symlinks=False)
            mode = stat.S_IMODE(info.st_mode)
            trusted_owner = info.st_uid in (0, os.geteuid())
            sticky_root = info.st_uid == 0 and bool(mode & stat.S_ISVTX)
            if (not stat.S_ISDIR(info.st_mode) or not trusted_owner
                or (mode & 0o022 and not sticky_root) or os.listxattr(fd)
                or (info.st_dev, info.st_ino) != (named.st_dev, named.st_ino)):
                raise RunnerError('unsafe_state_directory')
            if index == len(self.entries)-1 and (info.st_uid != os.geteuid() or mode != 0o700):
                raise RunnerError('unsafe_state_directory')

    def close(self):
        for _, fd in reversed(self.entries):
            os.close(fd)


def private_directory(value):
    if os.name != 'posix' or not hasattr(os, 'O_NOFOLLOW'):
        raise RunnerError('local_lock_unavailable')
    try:
        path = Path(value)
        if not path.is_absolute() or str(path.resolve()) != str(path) or path == Path('/'):
            raise RunnerError('unsafe_state_directory')
    except (OSError,ValueError,TypeError,RuntimeError):
        raise RunnerError('unsafe_state_directory')
    try:
        entries = [('', os.open('/', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC))]
        try:
            for component in path.parts[1:]:
                fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=entries[-1][1])
                entries.append((component, fd))
            directory = PrivateDirectory(entries)
            directory.verify()
            return directory
        except BaseException:
            for _, fd in reversed(entries): os.close(fd)
            raise
    except RunnerError:
        raise
    except (OSError, ValueError):
        raise RunnerError('unsafe_state_directory')


def verify_lock(directory, role, fd):
    try:
        directory.verify()
        info=os.fstat(fd)
        named=os.stat('lock-'+role,dir_fd=directory.fd,follow_symlinks=False)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid!=os.geteuid() or stat.S_IMODE(info.st_mode)!=0o600
            or info.st_nlink!=1 or os.listxattr(fd) or (info.st_dev,info.st_ino)!=(named.st_dev,named.st_ino)):
            raise RunnerError('unsafe_lock_file')
    except RunnerError:
        raise
    except (OSError,ValueError):
        raise RunnerError('lock_integrity_lost')


def lock_role(directory, role):
    import fcntl
    try:
        directory.verify()
        fd=os.open('lock-'+role, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=directory.fd)
        try:
            verify_lock(directory,role,fd)
            try:
                fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            except BlockingIOError:
                raise RunnerError('workflow_busy')
            verify_lock(directory,role,fd)
            return fd
        except BaseException:
            os.close(fd)
            raise
    except RunnerError:
        raise
    except (OSError,ValueError):
        raise RunnerError('local_lock_unavailable')


def reserve_run(directory,role,run_id):
    name='run-'+role+'-'+hashlib.sha256(run_id.encode('utf-8')).hexdigest()
    try:
        directory.verify()
        fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=directory.fd)
    except FileExistsError:
        raise RunnerError('run_id_already_used')
    except OSError:
        raise RunnerError('run_reservation_failed')
    try:
        # Reservation, not a write receipt. Never contains data or a credential.
        info=os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.geteuid() or stat.S_IMODE(info.st_mode)!=0o600 or info.st_nlink!=1 or os.listxattr(fd):
            raise RunnerError('run_reservation_failed')
        os.fsync(fd);os.fsync(directory.fd);directory.verify()
    except OSError:
        raise RunnerError('run_reservation_failed')
    finally:
        os.close(fd)


def run_workflow(role,run_id,enabled,executor,reporter,lock_dir,timeout):
    if not enabled:
        return {'status':'disabled','code':'workflow_disabled'}
    if role not in bridge.ROLES:
        return {'status':'blocked','code':'invalid_role'}
    try:
        bridge.idempotency(run_id,role)
        bridge.bounded_integer(timeout,1,3600,'invalid_timeout')
        directory=private_directory(lock_dir)
    except (RunnerError,bridge.BridgeError) as error:
        return {'status':'blocked','code':error.code}
    lock_fd=None
    try:
        try:
            lock_fd=lock_role(directory,role)
            verify_lock(directory,role,lock_fd)
            reserve_run(directory,role,run_id)
            verify_lock(directory,role,lock_fd)
        except RunnerError as error:
            return {'status':'busy' if error.code=='workflow_busy' else 'blocked','code':error.code}
        def verify():
            try:
                verify_lock(directory,role,lock_fd)
            except RunnerError:
                raise RunnerError('lock_integrity_lost')
        # A lost POST response is uncertain; do not start work or retry.
        try:
            verify()
        except RunnerError as error:
            return {'status':'blocked','code':error.code}
        try:
            record_id,revision=reporter.start(role,run_id)
            bridge.identifier(record_id)
            bridge.bounded_integer(revision,1,2_147_483_647,'invalid_revision')
            verify()
        except Exception:
            return {'status':'report_unconfirmed','code':'start_report_unconfirmed'}
        try:
            verify()
            result=executor(lock_fd,timeout,verify)
            verify()
            if result not in ('partial','blocked'):
                raise RunnerError('unexpected_executor_result')
            report_status='blocked'  # No complete Hermes model workflow has run.
            code='reading_list_saved_model_unavailable' if result=='partial' else 'model_workflow_unavailable'
        except RunnerError as error:
            if error.code=='lock_integrity_lost':
                return {'status':'report_unconfirmed','code':'lock_integrity_lost'}
            result='failed';report_status='failed';code=error.code
        except Exception:
            result='failed';report_status='failed';code='executor_failed'
        try:
            verify()
            reporter.finish(role,run_id,record_id,revision,report_status)
            verify()
        except Exception:
            return {'status':'report_unconfirmed','code':'finish_report_unconfirmed','localOutcome':result}
        return {'status':result,'code':code}
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
        directory.close()


def execute_fixed(argv,lock_fd,timeout,workdir,*,secret_pipe=None,verify=lambda:None):
    """Run a fixed local child; only the CLI below constructs its argv.

    The inherited flock descriptor keeps the lock if the parent is killed. The
    fixed child does not spawn descendants; this is not a general process-tree
    or remote-job fence. stdout/stderr are discarded to avoid exposing content.
    """
    descriptors=(lock_fd,) if secret_pipe is None else (lock_fd,secret_pipe[0])
    try:
        child=subprocess.Popen(argv,cwd=workdir,env={'PATH':os.defpath,'LANG':'C.UTF-8'},
            stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
            start_new_session=True,close_fds=True,pass_fds=descriptors)
    except (OSError,ValueError):
        raise RunnerError('child_start_failed')
    try:
        verify()
        if secret_pipe is not None:
            view=memoryview(secret_pipe[2])
            while view:
                written=os.write(secret_pipe[1],view)
                if written<=0:raise RunnerError('credential_transfer_failed')
                view=view[written:]
            os.close(secret_pipe[1]);secret_pipe[3][0]=True
        deadline=time.monotonic()+timeout
        while True:
            verify()
            remaining=deadline-time.monotonic()
            if remaining<=0:raise subprocess.TimeoutExpired(argv,timeout)
            try:
                status=child.wait(timeout=min(remaining,0.2))
                verify()
                break
            except subprocess.TimeoutExpired:
                if time.monotonic()>=deadline:raise
    except BaseException as error:
        try: os.killpg(child.pid,signal.SIGTERM)
        except ProcessLookupError: pass
        try: child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try: os.killpg(child.pid,signal.SIGKILL)
            except ProcessLookupError: pass
            child.wait()
        if isinstance(error,subprocess.TimeoutExpired):raise RunnerError('child_timeout')
        raise
    if status!=0:
        raise RunnerError('child_failed')
    return 'partial'


def check_workdir(workdir):
    directory=Path(__file__).resolve().parent
    try:
        candidate=Path(workdir)
        if not candidate.is_absolute() or str(candidate.resolve(strict=True))!=str(candidate) or candidate!=directory or not (directory/'client.py').is_file() or not (directory/'reading_list.py').is_file() or not (directory/'runner_worker.py').is_file():
            raise RunnerError('workdir_mismatch')
    except (OSError,ValueError,TypeError):
        raise RunnerError('workdir_mismatch')
    return directory


def run_reading_list(lock_fd,timeout,*,client,date,topic,output,workdir,verify=lambda:None):
    directory=check_workdir(workdir)
    bridge.business_date(date)
    # An inherited anonymous pipe binds the child to the exact connection and
    # token already used by the reporting client; neither is put in argv/env.
    payload=json.dumps({'base_url':client.base_url,'token':client.token,'timeout_seconds':client.timeout},separators=(',',':')).encode('utf-8')
    if len(payload)>4096:raise RunnerError('credential_transfer_failed')
    read_fd,write_fd=os.pipe();closed=[False]
    try:
        argv=[sys.executable,str(directory/'runner_worker.py'),'--credentials-fd',str(read_fd),'--date',date,'--topic',topic,'--output',output]
        return execute_fixed(argv,lock_fd,timeout,str(directory),secret_pipe=(read_fd,write_fd,payload,closed),verify=verify)
    finally:
        os.close(read_fd)
        if not closed[0]:os.close(write_fd)


def now():
    return dt.datetime.now(dt.timezone.utc).isoformat().replace('+00:00','Z')


class Reporter:
    def __init__(self,config):
        base,token,timeout=bridge.load_config(config)
        self.client=bridge.WorkbenchClient(base,token,timeout)
    def start(self,role,run_id):
        stamp=now();value={'title':'Hermes 工作流本机运行','status':'running','captureMode':'live','observedAt':stamp,'startedAt':stamp,'message':'本机固定工作流已启动；真实 Hermes 模型工作流尚未接入。','trigger':'local:'+run_id}
        item=self.client.report(role,value,key=run_id)['item']
        if not isinstance(item,dict) or item.get('kind')!='tasks' or not isinstance(item.get('data'),dict) or item['data'].get('type')!='agent-run' or item['data'].get('role')!=role or item['data'].get('status')!='running':
            raise RunnerError('unexpected_start_receipt')
        return item['id'],item['revision']
    def finish(self,role,run_id,record_id,revision,status):
        stamp=now();value={'title':'Hermes 工作流本机运行','status':status,'captureMode':'live','observedAt':stamp,'finishedAt':stamp,'message':'本机步骤结束；真实 Hermes 模型工作流尚未接入。'}
        item=self.client.report(role,value,record_id=record_id,revision=revision)['item']
        if not isinstance(item,dict) or item.get('id')!=record_id or item.get('kind')!='tasks' or item.get('revision')!=revision+1 or not isinstance(item.get('data'),dict) or item['data'].get('type')!='agent-run' or item['data'].get('role')!=role or item['data'].get('status')!=status:
            raise RunnerError('unexpected_finish_receipt')


def main(argv=None):
    parser=bridge.SafeParser(description=__doc__)
    parser.add_argument('--enable',action='store_true')
    parser.add_argument('--role',choices=bridge.ROLES)
    parser.add_argument('--run-id')
    parser.add_argument('--state-dir')
    parser.add_argument('--config')
    parser.add_argument('--workdir')
    parser.add_argument('--timeout',type=int,default=120)
    parser.add_argument('--operation',choices=('reading-list','model-workflow'))
    parser.add_argument('--date');parser.add_argument('--topic');parser.add_argument('--output')
    args=parser.parse_args(argv)
    if not args.enable:
        print(json.dumps({'status':'disabled','code':'workflow_disabled'}));return 0
    def interrupted(_signum,_frame):raise RunnerError('runner_interrupted')
    if os.name=='posix':
        signal.signal(signal.SIGTERM,interrupted)
        signal.signal(signal.SIGINT,interrupted)
    try:
        if not all((args.role,args.run_id,args.state_dir,args.config,args.workdir,args.operation)):
            raise RunnerError('required_configuration_missing')
        if args.operation=='reading-list' and (args.role!='reader-digest' or not all((args.date,args.topic,args.output))):
            raise RunnerError('reading_list_configuration_missing')
        check_workdir(args.workdir)
        # Lazy construction: disabled mode never reads configuration or credentials.
        class LazyReporter:
            def start(self,role,run_id):
                self.reporter=Reporter(args.config)
                return self.reporter.start(role,run_id)
            def finish(self,*values):return self.reporter.finish(*values)
        def executor(fd,timeout,verify):
            if args.operation=='model-workflow':return 'blocked'
            return run_reading_list(fd,timeout,client=reporter.reporter.client,date=args.date,topic=args.topic,output=args.output,workdir=args.workdir,verify=verify)
        reporter=LazyReporter()
        result=run_workflow(args.role,args.run_id,True,executor,reporter,args.state_dir,args.timeout)
    except (RunnerError,bridge.BridgeError) as error:
        result={'status':'blocked','code':error.code}
    except Exception:
        result={'status':'failed','code':'runner_failed'}
    print(json.dumps(result,ensure_ascii=True));return 1  # A partial local step or blocked model workflow is not a completed workflow.


if __name__=='__main__':
    sys.exit(main())
