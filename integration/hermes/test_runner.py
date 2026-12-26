"""Isolated executor contract tests; no live Hermes, models or production services."""
from __future__ import annotations

import contextlib
import json
from http.server import ThreadingHTTPServer
import io
import os
import socket
import stat
import subprocess
import sys
import time
from pathlib import Path
import tempfile
import threading
import unittest
from unittest import mock

import runner
from test_client import FixtureHandler, TOKEN, state


class Reporter:
    def __init__(self, *, start_error=None, finish_error=None):
        self.events = []
        self.start_error = start_error
        self.finish_error = finish_error

    def start(self, role, run_id):
        self.events.append(("start", role, run_id))
        if self.start_error:
            raise self.start_error
        return ("fixture-task", 7)

    def finish(self, role, run_id, record_id, revision, status):
        self.events.append(("finish", role, run_id, record_id, revision, status))
        if self.finish_error:
            raise self.finish_error


class RunnerDisabledTests(unittest.TestCase):
    def test_disabled_has_no_directory_configuration_network_or_executor_side_effect(self):
        reporter = mock.Mock()
        executor = mock.Mock(side_effect=AssertionError("executor must not run"))
        with tempfile.TemporaryDirectory(prefix="reader-runner-disabled-") as temporary:
            missing = Path(temporary) / "never-create"
            result = runner.run_workflow("reader-digest", "fixture-disabled-001", False, executor, reporter, missing, 2)
            self.assertEqual(result["status"], "disabled")
            self.assertFalse(missing.exists())
            executor.assert_not_called()
            reporter.start.assert_not_called()
            reporter.finish.assert_not_called()


@unittest.skipUnless(os.name == "posix", "POSIX single-host file locking required")
class RunnerPosixTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="reader-runner-fixture-")
        self.lock_dir = Path(self.temporary.name)
        os.chmod(self.lock_dir, 0o700)

    def tearDown(self):
        self.temporary.cleanup()

    def run_workflow(self, role="reader-digest", run_id="fixture-run-001", *, executor=None, reporter=None):
        operation = executor or (lambda _fd, _timeout: "partial")
        return runner.run_workflow(role, run_id, True, lambda fd, timeout, _verify: operation(fd, timeout), reporter or Reporter(), self.lock_dir, 2)

    def test_finished_run_has_real_revision_and_cannot_reuse_the_same_id(self):
        calls = []
        reporter = Reporter()
        result = self.run_workflow(executor=lambda fd, timeout: (calls.append((fd, timeout)) or "partial"), reporter=reporter)
        self.assertEqual(result["status"], "partial")
        self.assertEqual(len(calls), 1)
        self.assertEqual(reporter.events, [("start", "reader-digest", "fixture-run-001"), ("finish", "reader-digest", "fixture-run-001", "fixture-task", 7, "blocked")])
        second = self.run_workflow(executor=lambda *_: self.fail("must not replay"), reporter=reporter)
        self.assertNotEqual(second["status"], "partial")
        self.assertEqual(len(reporter.events), 2)

    def test_same_role_is_locked_for_the_whole_executor_other_role_is_independent(self):
        entered, release = threading.Event(), threading.Event()
        first_report = Reporter()
        result = []
        def held(_fd, _timeout):
            entered.set()
            if not release.wait(5):
                raise AssertionError("fixture release timeout")
            return "partial"
        thread = threading.Thread(target=lambda: result.append(self.run_workflow(executor=held, reporter=first_report)))
        thread.start()
        try:
            self.assertTrue(entered.wait(3))
            other_report = Reporter()
            busy = self.run_workflow(run_id="fixture-run-002", executor=lambda *_: self.fail("same role ran concurrently"), reporter=other_report)
            self.assertEqual(busy["status"], "busy")
            self.assertEqual(other_report.events, [])
            another = self.run_workflow(role="x-ops", run_id="fixture-run-003", executor=lambda *_: "blocked")
            self.assertEqual(another["status"], "blocked")
        finally:
            release.set()
            thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(result[0]["status"], "partial")

    def test_same_role_is_excluded_across_separate_processes(self):
        ready = self.lock_dir / "fixture-ready"
        code = r"""
import pathlib, sys
sys.path.insert(0, sys.argv[3])
import runner
class Reporter:
    def start(self, role, run_id): return ('fixture-child-task', 1)
    def finish(self, *args): pass
def execute(fd, timeout, verify):
    pathlib.Path(sys.argv[2]).write_text('ready')
    sys.stdin.readline()
    return 'partial'
result = runner.run_workflow('content-ops', 'fixture-child-001', True, execute, Reporter(), pathlib.Path(sys.argv[1]), 10)
sys.exit(0 if result['status'] == 'partial' else 2)
"""
        child = subprocess.Popen([sys.executable, "-c", code, str(self.lock_dir), str(ready), str(Path(runner.__file__).parent.resolve())], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        try:
            deadline = time.monotonic() + 15
            while not ready.exists() and child.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertTrue(ready.exists(), "isolated fixture process did not acquire the lock")
            reporter = Reporter()
            result = self.run_workflow(role="content-ops", run_id="fixture-parent-001", executor=lambda *_: self.fail("cross-process lock was bypassed"), reporter=reporter)
            self.assertEqual(result["status"], "busy")
            self.assertEqual(reporter.events, [])
        finally:
            if child.poll() is None:
                child.stdin.write("release\n")
                child.stdin.flush()
            try:
                _, errors = child.communicate(timeout=8)
            except subprocess.TimeoutExpired:
                child.kill()
                _, errors = child.communicate()
            self.assertEqual(child.returncode, 0, errors)

    def test_failed_or_uncertain_start_never_executes_and_never_retries(self):
        report = Reporter(start_error=RuntimeError("fixture sensitive start"))
        called = []
        stream = io.StringIO()
        with contextlib.redirect_stdout(stream), contextlib.redirect_stderr(stream):
            result = self.run_workflow(executor=lambda *_: called.append(True), reporter=report)
        self.assertNotEqual(result["status"], "partial")
        self.assertEqual(called, [])
        self.assertEqual(len(report.events), 1)
        self.assertNotIn("fixture sensitive start", stream.getvalue())
        retry = self.run_workflow(executor=lambda *_: called.append(True), reporter=report)
        self.assertNotEqual(retry["status"], "partial")
        self.assertEqual(len(report.events), 1)
        self.assertEqual(called, [])

    def test_failed_finish_is_unconfirmed_without_retry_and_does_not_emit_exception(self):
        reporter = Reporter(finish_error=RuntimeError("fixture sensitive finish"))
        stream = io.StringIO()
        with contextlib.redirect_stdout(stream), contextlib.redirect_stderr(stream):
            result = self.run_workflow(reporter=reporter)
        self.assertEqual(result["status"], "report_unconfirmed")
        self.assertEqual(len(reporter.events), 2)
        self.assertNotIn("fixture sensitive finish", stream.getvalue())
        self.assertNotIn("fixture sensitive finish", str(result))
        self.run_workflow(reporter=reporter)
        self.assertEqual(len(reporter.events), 2)

    def test_timeout_reaps_fixed_worker_and_reports_failure(self):
        pidfile = self.lock_dir / "fixture-worker-pid"
        script = "import os,pathlib,time;pathlib.Path(%r).write_text(str(os.getpid()));time.sleep(30)" % str(pidfile)
        reporter = Reporter()
        started = time.monotonic()
        result = runner.run_workflow("reader-digest", "fixture-timeout-1", True,
            lambda fd, timeout, verify: runner.execute_fixed([sys.executable, "-c", script], fd, timeout, str(self.lock_dir), verify=verify),
            reporter, self.lock_dir, 1)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(result["code"], "child_timeout")
        self.assertLess(time.monotonic() - started, 8)
        self.assertTrue(pidfile.exists())
        pid = int(pidfile.read_text())
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)
        self.assertEqual(reporter.events[-1][-1], "failed")
        self.assertEqual(self.run_workflow(run_id="fixture-after-timeout")["status"], "partial")

    def test_writable_nonsticky_ancestor_is_refused_before_reporting(self):
        parent = self.lock_dir / 'writable-parent'
        parent.mkdir(mode=0o700)
        os.chmod(parent, 0o777)
        nested = parent / 'state'
        nested.mkdir(mode=0o700)
        reporter = Reporter()
        result = runner.run_workflow('reader-digest', 'fixture-writable-parent', True,
            lambda *_: self.fail('must not run'), reporter, nested, 2)
        self.assertEqual(result['status'], 'blocked')
        self.assertEqual(reporter.events, [])

    @unittest.skipUnless(sys.platform.startswith('linux') and os.geteuid() == 0, 'requires Linux root for isolated UID-drop fixture')
    def test_root_owned_sticky_parent_rejects_another_uid_renaming_state(self):
        parent = self.lock_dir.parent
        info = parent.stat()
        if info.st_uid != 0 or not (info.st_mode & stat.S_ISVTX):
            self.skipTest('fixture needs a root-owned sticky temporary parent')
        # The dropped UID is used only for this synthetic child process. The
        # fixture directory is retained by the owning parent for cleanup.
        code = "import os,sys\ntry: os.rename(sys.argv[1],sys.argv[2])\nexcept PermissionError: sys.exit(0)\nsys.exit(1)"
        def drop():
            os.setgroups([])
            os.setgid(65534)
            os.setuid(65534)
        child = subprocess.run([sys.executable, '-c', code, str(self.lock_dir), str(parent / (self.lock_dir.name + '-stolen'))],
            preexec_fn=drop, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=5)
        self.assertEqual(child.returncode, 0, child.stderr.decode(errors='replace'))
        self.assertTrue(self.lock_dir.is_dir())

    def test_path_and_lock_replacement_stop_fixed_worker_without_finishing_report(self):
        # These changes are made by the same UID solely to emulate corruption;
        # same-UID writers remain trusted and are not excluded by chmod/flock.
        for kind in ('parent', 'lock'):
            base = self.lock_dir / ('fixture-' + kind)
            base.mkdir(mode=0o700)
            parent = base / 'parent'
            parent.mkdir(mode=0o700)
            state_dir = parent / 'state'
            state_dir.mkdir(mode=0o700)
            ready = base / 'ready'
            script = "import pathlib,time;pathlib.Path(%r).write_text('ready');time.sleep(30)" % str(ready)
            reporter = Reporter()
            results = []
            def run():
                results.append(runner.run_workflow('reader-digest', 'fixture-replace-'+kind, True,
                    lambda fd, timeout, verify: runner.execute_fixed([sys.executable, '-c', script], fd, timeout, str(base), verify=verify),
                    reporter, state_dir, 10))
            thread = threading.Thread(target=run)
            thread.start()
            try:
                deadline = time.monotonic() + 8
                while not ready.exists() and thread.is_alive() and time.monotonic() < deadline:
                    time.sleep(.02)
                self.assertTrue(ready.exists(), 'fixed worker did not start')
                if kind == 'parent':
                    parent.rename(base / 'old-parent')
                    parent.mkdir(mode=0o700)
                    (parent / 'state').mkdir(mode=0o700)
                else:
                    lock = state_dir / 'lock-reader-digest'
                    lock.unlink()
                    lock.touch(mode=0o600)
                    os.chmod(lock, 0o600)
                thread.join(8)
                self.assertFalse(thread.is_alive(), 'worker was not stopped')
                self.assertEqual(results[0], {'status':'report_unconfirmed','code':'lock_integrity_lost'})
                self.assertEqual(len(reporter.events), 1)
                self.assertEqual(reporter.events[0][0], 'start')
            finally:
                thread.join(12)
                self.assertFalse(thread.is_alive())

    def test_parent_sigkill_does_not_release_lock_while_fixed_worker_is_alive(self):
        ready, release = self.lock_dir / "fixture-child-ready", self.lock_dir / "fixture-child-release"
        script = "import pathlib,time;pathlib.Path(%r).write_text('ready');p=pathlib.Path(%r);deadline=time.monotonic()+20\nwhile not p.exists() and time.monotonic()<deadline: time.sleep(.02)" % (str(ready), str(release))
        parent_script = r"""
import pathlib, sys
sys.path.insert(0, sys.argv[2])
import runner
class Reporter:
    def start(self, role, run_id): return ('fixture-child-task', 1)
    def finish(self, *args): pass
def run(fd, timeout, verify):
    return runner.execute_fixed([sys.executable, '-c', sys.argv[3]], fd, timeout, sys.argv[1], verify=verify)
runner.run_workflow('reader-digest', 'fixture-parent-killed', True, run, Reporter(), pathlib.Path(sys.argv[1]), 30)
"""
        child = subprocess.Popen([sys.executable, "-c", parent_script, str(self.lock_dir), str(Path(runner.__file__).parent.resolve()), script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 10
            while not ready.exists() and child.poll() is None and time.monotonic() < deadline:
                time.sleep(.02)
            self.assertTrue(ready.exists(), "fixed worker did not start")
            child.kill()
            child.wait(timeout=5)
            result = self.run_workflow(run_id="fixture-after-sigkill")
            self.assertEqual(result["status"], "busy")
            release.write_text("release")
            deadline = time.monotonic() + 8
            while result["status"] == "busy" and time.monotonic() < deadline:
                time.sleep(.05)
                result = self.run_workflow(run_id="fixture-after-sigkill")
            self.assertEqual(result["status"], "partial")
        finally:
            release.write_text("release")
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)

    def test_executor_failure_is_reported_without_treating_it_as_success(self):
        reporter = Reporter()
        def fail(_fd, _timeout):
            raise runner.RunnerError("fixture_failure")
        result = self.run_workflow(executor=fail, reporter=reporter)
        self.assertEqual(result["status"], "failed")
        self.assertEqual(reporter.events[-1][-1], "failed")
        self.assertEqual(len(reporter.events), 2)

    def test_unknown_executor_result_is_not_promoted_to_success(self):
        reporter = Reporter()
        result = self.run_workflow(executor=lambda *_: "success", reporter=reporter)
        self.assertNotIn(result["status"], ("success", "completed", "ok"))
        self.assertNotIn(reporter.events[-1][-1], ("success", "completed", "ok"))

    def test_real_fixed_reading_list_cli_with_only_local_http_fixture(self):
        state.reset()
        server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            bridge = runner.bridge
            base = "http://127.0.0.1:" + str(server.server_port)
            client = bridge.WorkbenchClient(base, TOKEN, 3)
            client.create("articles", {"title": "Synthetic AI item", "url": "https://example.test/item", "readingTopic": "ai", "sourceDate": "2026-10-29"}, "fixture-seed-001")
            state.calls.clear()
            token = self.lock_dir / "token"
            token.write_text(TOKEN)
            os.chmod(token, 0o600)
            config = self.lock_dir / "config.json"
            config.write_text(json.dumps({"base_url": base, "token_file": str(token), "timeout_seconds": 3}))
            output = self.lock_dir / "reading.json"
            command = [sys.executable, str(Path(runner.__file__).resolve()), "--enable", "--role", "reader-digest", "--run-id", "fixture-cli-run-1", "--state-dir", str(self.lock_dir), "--config", str(config), "--workdir", str(Path(runner.__file__).parent.resolve()), "--timeout", "8", "--operation", "reading-list", "--date", "2026-10-29", "--topic", "ai", "--output", str(output)]
            proc = subprocess.run(command, capture_output=True, text=True, timeout=15)
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            response = json.loads(proc.stdout)
            self.assertEqual(response["status"], "partial")
            self.assertEqual(response["code"], "reading_list_saved_model_unavailable")
            self.assertNotIn(TOKEN, proc.stdout + proc.stderr)
            self.assertEqual(len(json.loads(output.read_text())["items"]), 1)
            reports = [v for (kind, _), v in state.records.items() if kind == "tasks"]
            self.assertEqual(len(reports), 1)
            self.assertEqual(reports[0]["data"]["role"], "reader-digest")
            self.assertEqual(reports[0]["data"]["status"], "blocked")
            self.assertEqual([call["method"] for call in state.calls].count("POST"), 1)
            self.assertEqual([call["method"] for call in state.calls].count("PATCH"), 1)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    def test_lost_committed_start_response_stops_execution_and_never_replays(self):
        state.reset()
        class DroppedStart(FixtureHandler):
            def respond(self, value, status=200):
                if self.command == "POST" and self.path == "/api/workbench/records/tasks":
                    self.connection.shutdown(socket.SHUT_RDWR)
                    self.connection.close()
                    return
                return super().respond(value, status)
        server = ThreadingHTTPServer(("127.0.0.1", 0), DroppedStart)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            token = self.lock_dir / "token"
            token.write_text(TOKEN)
            os.chmod(token, 0o600)
            config = self.lock_dir / "config.json"
            config.write_text(json.dumps({"base_url": "http://127.0.0.1:" + str(server.server_port), "token_file": str(token), "timeout_seconds": 3}))
            command = [sys.executable, str(Path(runner.__file__).resolve()), "--enable", "--role", "x-ops", "--run-id", "fixture-dropped-run", "--state-dir", str(self.lock_dir), "--config", str(config), "--workdir", str(Path(runner.__file__).parent.resolve()), "--timeout", "5", "--operation", "model-workflow"]
            first = subprocess.run(command, capture_output=True, text=True, timeout=10)
            self.assertEqual(first.returncode, 1)
            self.assertEqual(json.loads(first.stdout)["status"], "report_unconfirmed")
            self.assertNotIn(TOKEN, first.stdout + first.stderr)
            self.assertEqual(len([v for (kind, _), v in state.records.items() if kind == "tasks"]), 1)
            self.assertEqual(len(state.calls), 1)
            second = subprocess.run(command, capture_output=True, text=True, timeout=10)
            self.assertEqual(second.returncode, 1)
            self.assertEqual(json.loads(second.stdout)["status"], "blocked")
            self.assertEqual(len(state.calls), 1)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    @unittest.skipUnless(sys.platform.startswith("linux") and Path("/proc/self/task").exists(), "requires Linux procfs for child-argument verification")
    def test_start_configuration_swap_keeps_original_identity_out_of_process_arguments_and_environment(self):
        state.reset()
        config = self.lock_dir / "snapshot-config.json"
        token_a = self.lock_dir / "token-a"
        token_b = self.lock_dir / "token-b"
        token_b_value = "rwb_" + "fixture_other_identity_not_a_real_credential_2026"
        token_a.write_text(TOKEN)
        token_b.write_text(token_b_value)
        os.chmod(token_a, 0o600)
        os.chmod(token_b, 0o600)
        observed = {"a": [], "b": [], "worker_argv_leak": None, "worker_env_leak": None}
        launched = {"proc": None}
        replacement = {}
        class FirstService(FixtureHandler):
            def respond(self, value, status=200):
                if self.command == "POST" and self.path == "/api/workbench/records/tasks":
                    config.write_text(json.dumps(replacement))
                return super().respond(value, status)
            def do_GET(self):
                observed["a"].append(self.path)
                if self.path.startswith("/api/topics?"):
                    parent = launched["proc"]
                    children = Path(f"/proc/{parent.pid}/task/{parent.pid}/children").read_text().split()
                    if children:
                        child = children[0]
                        argv = Path(f"/proc/{child}/cmdline").read_bytes()
                        environ = Path(f"/proc/{child}/environ").read_bytes()
                        observed["worker_argv_leak"] = TOKEN.encode() in argv or token_b_value.encode() in argv
                        observed["worker_env_leak"] = TOKEN.encode() in environ or token_b_value.encode() in environ
                return super().do_GET()
        class SecondService(FixtureHandler):
            def do_GET(self):
                observed["b"].append(self.path)
                return super().do_GET()
            def do_POST(self):
                observed["b"].append(self.path)
                return super().do_POST()
            def do_PATCH(self):
                observed["b"].append(self.path)
                return super().do_PATCH()
        a = ThreadingHTTPServer(("127.0.0.1", 0), FirstService)
        b = ThreadingHTTPServer(("127.0.0.1", 0), SecondService)
        threads = [threading.Thread(target=server.serve_forever, daemon=True) for server in (a,b)]
        for thread in threads: thread.start()
        try:
            base_a = "http://127.0.0.1:" + str(a.server_port)
            replacement.update({"base_url": "http://127.0.0.1:" + str(b.server_port), "token_file": str(token_b), "timeout_seconds": 3})
            config.write_text(json.dumps({"base_url":base_a,"token_file":str(token_a),"timeout_seconds":3}))
            runner.bridge.WorkbenchClient(base_a, TOKEN, 3).create("articles", {"title":"Fixture only", "url":"https://example.test/a", "readingTopic":"ai", "sourceDate":"2026-10-29"}, "fixture-seed-snapshot")
            output = self.lock_dir / "snapshot-reading.json"
            command = [sys.executable,str(Path(runner.__file__).resolve()),"--enable","--role","reader-digest","--run-id","fixture-snapshot-001","--state-dir",str(self.lock_dir),"--config",str(config),"--workdir",str(Path(runner.__file__).parent.resolve()),"--timeout","8","--operation","reading-list","--date","2026-10-29","--topic","ai","--output",str(output)]
            proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            launched["proc"] = proc
            stdout,stderr = proc.communicate(timeout=15)
            self.assertEqual(proc.returncode,1)
            self.assertEqual(json.loads(stdout)["status"],"partial")
            self.assertEqual(len(json.loads(output.read_text())["items"]),1)
            self.assertTrue(any(path.startswith("/api/topics?") for path in observed["a"]))
            self.assertEqual(observed["b"],[])
            self.assertIs(observed["worker_argv_leak"],False)
            self.assertIs(observed["worker_env_leak"],False)
            self.assertNotIn(TOKEN,stdout+stderr)
            self.assertNotIn(token_b_value,stdout+stderr)
        finally:
            for server in (a,b):
                server.shutdown()
                server.server_close()
            for thread in threads:thread.join(timeout=3)

    def test_cli_rejects_relative_or_symlink_workdir_before_report_or_lock(self):
        actual = Path(runner.__file__).parent.resolve()
        alias = self.lock_dir / "installation-alias"
        alias.symlink_to(actual, target_is_directory=True)
        for index, workdir in enumerate(("integration/hermes", str(alias))):
            state_dir = self.lock_dir / ("state-" + str(index))
            state_dir.mkdir(mode=0o700)
            command = [sys.executable, str(Path(runner.__file__).resolve()), "--enable", "--role", "x-ops", "--run-id", "fixture-bad-workdir-" + str(index), "--state-dir", str(state_dir), "--config", str(self.lock_dir / "never-read-config"), "--workdir", workdir, "--timeout", "2", "--operation", "model-workflow"]
            proc = subprocess.run(command, capture_output=True, text=True, timeout=8)
            self.assertEqual(proc.returncode, 1)
            self.assertEqual(json.loads(proc.stdout)["code"], "workdir_mismatch")
            self.assertEqual(list(state_dir.iterdir()), [])

    def test_private_directory_and_symlink_are_refused_without_reporting(self):
        reporter = Reporter()
        unsafe = self.lock_dir / "unsafe"
        unsafe.mkdir(mode=0o755)
        os.chmod(unsafe, 0o755)
        result = runner.run_workflow("reader-digest", "fixture-unsafe-1", True, lambda *_: self.fail("unsafe executor"), reporter, unsafe, 2)
        self.assertNotEqual(result["status"], "partial")
        self.assertEqual(reporter.events, [])
        target = self.lock_dir / "target"
        target.mkdir(mode=0o700)
        alias = self.lock_dir / "alias"
        alias.symlink_to(target, target_is_directory=True)
        result = runner.run_workflow("reader-digest", "fixture-alias-01", True, lambda *_: self.fail("symlink executor"), reporter, alias, 2)
        self.assertNotEqual(result["status"], "partial")
        self.assertEqual(reporter.events, [])


if __name__ == "__main__":
    unittest.main()
