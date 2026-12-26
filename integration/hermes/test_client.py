"""Isolated stdlib HTTP contracts; no actual workbench, Hermes or platform is used."""
import contextlib
import copy
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from unittest import mock

CLIENT_PATH = Path(__file__).with_name("client.py")
spec = importlib.util.spec_from_file_location("hermes_workbench_client", CLIENT_PATH)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
TOKEN = "rwb_" + "fixture_only_not_a_real_credential_2026"


class State:
    def reset(self):
        self.calls, self.records, self.receipts, self.mode = [], {}, {}, "normal"


state = State()


class FixtureHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def respond(self, value, status=200):
        body = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.handle_request()

    def do_POST(self):
        self.handle_request()

    def do_PATCH(self):
        self.handle_request()

    def handle_request(self):
        parsed = urllib.parse.urlsplit(self.path)
        raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        payload = json.loads(raw) if raw else None
        state.calls.append({"method": self.command, "path": self.path, "headers": dict(self.headers), "body": payload})
        if self.headers.get("Authorization") != "Bearer " + TOKEN:
            return self.respond({"error": "not the fixture identity"}, 401)
        if parsed.path == "/api/workbench/health":
            if state.mode == "redirect":
                self.send_response(302)
                self.send_header("Location", "http://127.0.0.1:1/sink?secret=" + TOKEN)
                self.end_headers()
                return
            if state.mode == "oversized-header":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(bridge.MAX_RESPONSE + 1))
                self.end_headers()
                return
            if state.mode in ("slow", "drip", "oversized-stream"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                try:
                    if state.mode == "oversized-stream":
                        self.wfile.write(b" " * (bridge.MAX_RESPONSE + 1))
                    elif state.mode == "slow":
                        self.wfile.write(b" ")
                        self.wfile.flush()
                        time.sleep(2)
                        self.wfile.write(b"{}")
                    else:
                        for _ in range(15):
                            self.wfile.write(b" ")
                            self.wfile.flush()
                            time.sleep(.15)
                        self.wfile.write(b"{}")
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                return
            if state.mode == "http-error":
                return self.respond({"error": TOKEN + " vendor-password-must-not-print", "code": TOKEN}, 503)
            if state.mode == "bad-json":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b"not-json " + TOKEN.encode())
                return
            if state.mode == "credential-echo":
                return self.respond({"apiKey": "vendor-password-must-not-print", "nested": {"Authorization": "Bearer vendor-secret"}, "message": "unexpected echo " + TOKEN, TOKEN: "fixture-only-key", "checkedAt": "2026-10-29T00:00:00Z"})
            return self.respond({"checkedAt": "2026-10-29T00:00:00Z", "maintenanceAgents": {"reports": []}})
        if parsed.path == "/api/topics":
            query = urllib.parse.parse_qs(parsed.query)
            date = query.get("date", [None])[0]
            topic = {"id": 1, "slug": "ai", "name": "Fixture AI", "date": date, "eligible": True, "enabled": True, "forced": False, "query_hints": "fixture only", "collection_interval_days": 1}
            if state.mode == "ineligible-plan":
                topic["eligible"] = False
            return self.respond({"date": date, "timezone": "Asia/Shanghai", "force": False, "topics": [topic], "plan": [topic]})
        segments = parsed.path.split("/")
        if len(segments) < 5 or segments[:4] != ["", "api", "workbench", "records"]:
            return self.respond({"error": "fixture missing route"}, 404)
        kind, record_id = segments[4], segments[5] if len(segments) == 6 else None
        if self.command == "GET":
            if record_id:
                item = state.records.get((kind, record_id))
                return self.respond({"item": item}, 200 if item else 404)
            return self.respond({"items": [item for (stored_kind, _), item in state.records.items() if stored_kind == kind], "nextOffset": None})
        if self.command == "POST":
            key = self.headers.get("Idempotency-Key")
            fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
            receipt = state.receipts.get((kind, key))
            if receipt:
                return self.respond({"item": receipt[1]}, 201) if receipt[0] == fingerprint else self.respond({"error": TOKEN}, 409)
            record_id = "fixture-" + str(len(state.records) + 1)
            item = {"id": record_id, "kind": kind, "revision": 1, "data": copy.deepcopy(payload["data"]), "actorId": "one-fixture-hermes"}
            state.records[(kind, record_id)] = item
            state.receipts[(kind, key)] = (fingerprint, copy.deepcopy(item))
            return self.respond({"item": item}, 201)
        item = state.records.get((kind, record_id))
        if not item:
            return self.respond({"error": "fixture absent"}, 404)
        if payload["revision"] != item["revision"]:
            return self.respond({"error": TOKEN + " conflict-private-detail"}, 409)
        item["data"].update(payload["data"])
        item["revision"] += 1
        return self.respond({"item": item})


class BridgeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.origin = "http://127.0.0.1:" + str(cls.server.server_port)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=3)

    def setUp(self):
        state.reset()
        self.temporary = tempfile.TemporaryDirectory(prefix="reader-hermes-bridge-fixture-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.token_path = self.root / "fixture-token"
        self.token_path.write_text(TOKEN + "\n", encoding="ascii")
        self.token_path.chmod(0o600)
        self.config_path = self.root / "config.json"
        self.config_path.write_text(json.dumps({"base_url": self.origin, "token_file": "fixture-token", "timeout_seconds": 2}), encoding="utf-8")
        self.client = bridge.WorkbenchClient(self.origin, TOKEN, 2)

    def assert_code(self, code, operation, status=None):
        with self.assertRaises(bridge.BridgeError) as result:
            operation()
        self.assertEqual(result.exception.code, code)
        if status is not None:
            self.assertEqual(result.exception.status, status)

    def report(self, status="completed"):
        return {"title": "Isolated fixture report", "status": status, "observedAt": "2026-10-29T00:00:00Z", "captureMode": "historical", "message": "Fixture only; not actual agent liveness."}

    def test_default_and_explicit_plan_never_read_config_or_use_network(self):
        for args in ([], ["--config", "must-not-read", "plan"]):
            out = io.StringIO()
            with mock.patch.object(bridge, "load_config", side_effect=AssertionError("configuration read")), contextlib.redirect_stdout(out):
                self.assertEqual(bridge.main(args), 0)
            result = json.loads(out.getvalue())
            self.assertFalse(result["networkUsed"])
            self.assertFalse(result["configurationLoaded"])
            self.assertFalse(result["publishingSupported"])
        self.assertEqual(state.calls, [])

    def test_loads_only_dedicated_token_file_and_fixed_config_fields(self):
        base, token, timeout = bridge.load_config(self.config_path)
        self.assertEqual((base, token, timeout), (self.origin, TOKEN, 2))
        for value in ({"base_url": self.origin}, {"base_url": self.origin, "token_file": "fixture-token", "apiKey": TOKEN}):
            self.config_path.write_text(json.dumps(value))
            self.assert_code("invalid_config_fields", lambda: bridge.load_config(self.config_path))
        self.token_path.write_text("ADMIN_TOKEN=not-a-workbench-client")
        self.assert_code("invalid_token_file", lambda: bridge.credential_file(self.token_path))

    @unittest.skipIf(os.name == "nt", "POSIX ownership/mode enforcement is a Linux check, not a Windows ACL claim")
    def test_linux_token_file_requires_current_owner_and_private_mode(self):
        self.token_path.chmod(0o644)
        self.assert_code("token_file_permissions", lambda: bridge.credential_file(self.token_path))
        self.token_path.chmod(0o600)
        self.assertEqual(bridge.credential_file(self.token_path), TOKEN)

    def test_url_credentials_queries_fragments_paths_and_public_http_are_rejected(self):
        for value in ("https://user:secret@example.test", "https://example.test?token=" + TOKEN, "https://example.test/#x", "https://example.test/api", "http://example.test", "https://example.test\\evil", "https://example.test\nAuthorization:x", "https://example.test:99999"):
            with self.assertRaises(bridge.BridgeError):
                bridge.base_address(value)
        self.assertEqual(bridge.base_address("https://reader.jintao.co.uk/"), "https://reader.jintao.co.uk")
        self.assertEqual(state.calls, [])

    def test_record_headers_envelopes_and_pagination_match_existing_rest(self):
        self.client.list("accounts", 50, 100, "真实 账号")
        call = state.calls[-1]
        self.assertEqual(call["method"], "GET")
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(call["path"]).query), {"limit": ["50"], "offset": ["100"], "q": ["真实 账号"]})
        item = self.client.create("projects", {"title": "Fixture source", "body": "original"}, "fixture-project-0001")["item"]
        self.assertEqual(state.calls[-1]["headers"]["Authorization"], "Bearer " + TOKEN)
        self.assertNotIn("Origin", state.calls[-1]["headers"])
        self.assertEqual(state.calls[-1]["headers"]["Idempotency-Key"], "fixture-project-0001")
        self.assertEqual(state.calls[-1]["body"], {"data": {"title": "Fixture source", "body": "original"}})
        self.assertEqual(self.client.get("projects", item["id"])["item"]["revision"], 1)
        updated = self.client.update("projects", item["id"], {"body": "changed"}, 1)["item"]
        self.assertEqual(updated["revision"], 2)
        self.assertEqual(state.calls[-1]["body"], {"data": {"body": "changed"}, "revision": 1})

    def test_stable_create_receipt_is_reused_and_changed_payload_conflicts(self):
        one = self.client.create("topics", {"title": "Fixture"}, "fixture-topic-0001")
        two = self.client.create("topics", {"title": "Fixture"}, "fixture-topic-0001")
        self.assertEqual(one, two)
        self.assertEqual(len(state.records), 1)
        self.assert_code("http_error", lambda: self.client.create("topics", {"title": "Different"}, "fixture-topic-0001"), 409)
        self.assertEqual(len(state.records), 1)

    def test_final_role_prefixed_idempotency_key_stays_within_bridge_limit(self):
        for role in bridge.ROLES:
            prefix = "hermes:" + role + ":"
            raw = "a" * (200 - len(prefix))
            self.assertEqual(len(bridge.idempotency(raw, role)), 200)
            self.assert_code("invalid_idempotency_key", lambda: bridge.idempotency(raw + "a", role))
        self.assertEqual(len(bridge.idempotency("a" * 200)), 200)
        self.assert_code("invalid_idempotency_key", lambda: bridge.idempotency("a" * 201))
        self.assertEqual(state.calls, [])

    def test_stale_revision_is_passed_to_server_once_without_refresh_or_overwrite(self):
        item = self.client.create("projects", {"title": "Fixture", "body": "old"}, "fixture-cas-00001")["item"]
        self.client.update("projects", item["id"], {"body": "current"}, 1)
        before = len(state.calls)
        self.assert_code("http_error", lambda: self.client.update("projects", item["id"], {"body": "must not replace"}, 1), 409)
        self.assertEqual(len(state.calls), before + 1)
        self.assertEqual(state.records[("projects", item["id"])]["data"]["body"], "current")

    def test_three_workflows_share_one_identity_but_not_each_others_receipts(self):
        reports = {role: self.client.report(role, self.report(), key="same-real-run-id")["item"] for role in bridge.ROLES}
        self.assertEqual(len({item["id"] for item in reports.values()}), 3)
        self.assertEqual({item["actorId"] for item in reports.values()}, {"one-fixture-hermes"})
        keys = {call["headers"].get("Idempotency-Key") for call in state.calls}
        self.assertEqual(keys, {"hermes:" + role + ":same-real-run-id" for role in bridge.ROLES})
        for role, item in reports.items():
            again = self.client.report(role, self.report(), key="same-real-run-id")["item"]
            self.assertEqual(again["id"], item["id"])
            self.assertNotIn("lastSuccessAt", again["data"])
            self.assertEqual(again["data"]["observedAt"], "2026-10-29T00:00:00Z")
        changed = self.client.report("content-ops", self.report("blocked"), record_id=reports["content-ops"]["id"], revision=1)
        self.assertEqual(changed["item"]["revision"], 2)
        self.assertEqual(state.records[("tasks", reports["reader-digest"]["id"])]["revision"], 1)
        self.assert_code("report_role_mismatch", lambda: self.client.report("x-ops", self.report(), record_id=reports["content-ops"]["id"], revision=2))

    def test_collection_plan_uses_actual_public_route_and_explicit_business_date(self):
        result = self.client.collection_plan("2026-10-29", "ai")
        self.assertEqual(result["date"], "2026-10-29")
        self.assertEqual(state.calls[-1]["path"], "/api/topics?collectionDue=1&date=2026-10-29&topic=ai")
        for date in ("2026-02-30", None, "today", "2026-10-29?force=1"):
            with self.assertRaises(bridge.BridgeError):
                self.client.collection_plan(date)
        state.mode = "ineligible-plan"
        self.assert_code("ineligible_collection_plan", lambda: self.client.collection_plan("2026-10-29"))

    def test_no_arbitrary_endpoints_publish_delete_or_configuration_writes(self):
        for path, method in (("/api/workbench/agents", "POST"), ("/api/workbench/publish", "POST"), ("/api/workbench/platform-metrics", "POST"), ("/api/workbench/records/accounts", "POST"), ("/api/workbench/records/models", "GET"), ("/api/workbench/records/topics/id", "DELETE"), ("/api/workbench/records/topics?token=x", "GET"), ("//evil.invalid/api/workbench/health", "GET"), ("/api/topics?collectionDue=1&date=2026-10-29&force=1", "GET")):
            self.assert_code("endpoint_not_allowed", lambda: self.client._request(path, method))
        self.assert_code("publishing_not_supported", lambda: self.client.create("tasks", {"title": "Not allowed", "type": "publish"}, "fixture-publish-01"))
        self.assert_code("record_kind_not_writable", lambda: self.client.create("accounts", {"name": "Not allowed"}, "fixture-account-01"))
        self.assertEqual(state.calls, [])

    def test_updating_existing_publication_is_read_only_and_never_patched(self):
        state.records[("tasks", "existing-publication")] = {"id": "existing-publication", "revision": 5, "data": {"type": "publish"}}
        self.assert_code("publishing_not_supported", lambda: self.client.update("tasks", "existing-publication", {"status": "pending"}, 5))
        self.assertEqual([call["method"] for call in state.calls], ["GET"])

    def test_agent_reports_cannot_bypass_the_role_checked_report_command(self):
        self.assert_code("use_report_command_for_agent_runs", lambda: self.client.create("tasks", {"title": "Fixture", "type": "agent-run", "role": "x-ops"}, "fixture-no-bypass-1"))
        state.records[("tasks", "existing-agent-run")] = {"id": "existing-agent-run", "revision": 1, "data": {"type": "agent-run", "role": "x-ops"}}
        self.assert_code("use_report_command_for_agent_runs", lambda: self.client.update("tasks", "existing-agent-run", {"status": "completed"}, 1))
        self.assertEqual([call["method"] for call in state.calls], ["GET"])

    def test_nested_credentials_actor_spoofing_and_reserved_fields_are_rejected(self):
        values = ({"title": "Fixture", "nested": [{"apiKey": "secret"}]}, {"title": "Fixture", "secrets": {}}, {"title": "Fixture", "body": "oops " + TOKEN}, {"title": "Fixture", "_publicationTrusted": True}, {"title": "Fixture", "actorId": "someone-else"})
        for value in values:
            with self.assertRaises(bridge.BridgeError):
                self.client.create("topics", value, "fixture-safe-00001")
        self.assertEqual(state.calls, [])

    def test_nonfinite_python_values_are_rejected_before_serialization_or_network(self):
        for value in (float("nan"), float("inf"), float("-inf")):
            self.assert_code("invalid_json_number", lambda: self.client.create("topics", {"title": "Fixture", "numeric": value}, "fixture-numeric-001"))
        self.assertEqual(state.calls, [])

    def test_bridge_credential_cannot_enter_query_record_id_or_persisted_idempotency_key(self):
        for operation in (lambda: self.client.list("topics", query=TOKEN), lambda: self.client.get("topics", TOKEN), lambda: self.client.create("topics", {"title": "Fixture"}, TOKEN), lambda: self.client.create("topics", {"title": "Fixture", TOKEN: "not allowed"}, "fixture-key-name-01")):
            with self.assertRaises(bridge.BridgeError):
                operation()
        self.assertEqual(state.calls, [])

    def test_cli_utf8_record_data_round_trips_through_portable_json_output(self):
        path = self.root / "unicode-data.json"
        path.write_text(json.dumps({"title": "隔离验收：中文与 🔥", "body": "第一段\n\n保留原文。"}, ensure_ascii=False), encoding="utf-8")
        result = subprocess.run([sys.executable, str(CLIENT_PATH), "--config", str(self.config_path), "create", "projects", "--data-file", str(path), "--idempotency-key", "fixture-unicode-01"], capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["item"]["data"]["title"], "隔离验收：中文与 🔥")
        self.assertEqual(state.calls[-1]["body"]["data"]["body"], "第一段\n\n保留原文。")

    def test_reports_never_synthesize_dates_success_or_plan_and_validate_supplied_facts(self):
        for patch in ({"observedAt": None}, {"observedAt": "2026-02-30T00:00:00Z"}, {"captureMode": None}, {"status": "published"}, {"lastSuccessAt": "today"}, {"failureStreak": True}, {"role": "other"}, {"reportedByName": "spoofed"}):
            with self.assertRaises(bridge.BridgeError):
                self.client.report("reader-digest", {**self.report(), **patch}, key="fixture-report-01")
        self.assertEqual(state.calls, [])

    def test_redirect_is_never_followed(self):
        state.mode = "redirect"
        self.assert_code("redirect_not_allowed", self.client.health, 302)
        self.assertEqual(len(state.calls), 1)
        self.assertTrue(state.calls[0]["path"].endswith("/health"))

    def test_declared_and_streamed_response_bounds(self):
        for mode in ("oversized-header", "oversized-stream"):
            state.mode = mode
            self.assert_code("response_too_large", self.client.health)

    def test_stalled_and_dripping_responses_have_a_read_deadline(self):
        client = bridge.WorkbenchClient(self.origin, TOKEN, 1)
        for mode in ("slow", "drip"):
            state.mode = mode
            start = time.monotonic()
            with self.assertRaises(bridge.BridgeError):
                client.health()
            self.assertLess(time.monotonic() - start, 1.8)

    def test_environment_proxy_settings_are_not_inherited_for_credentials(self):
        with mock.patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:1", "HTTPS_PROXY": "http://127.0.0.1:1", "NO_PROXY": ""}):
            self.assertIn("checkedAt", self.client.health())

    def test_cli_redacts_success_and_does_not_echo_upstream_errors_or_invalid_arguments(self):
        for mode in ("credential-echo", "http-error", "bad-json"):
            state.mode = mode
            result = subprocess.run([sys.executable, str(CLIENT_PATH), "--config", str(self.config_path), "health"], capture_output=True, text=True, timeout=5)
            serialized = result.stdout + result.stderr
            self.assertNotIn(TOKEN, serialized)
            self.assertNotIn("vendor-password-must-not-print", serialized)
            self.assertNotIn("vendor-secret", serialized)
            if mode == "credential-echo":
                self.assertEqual(result.returncode, 0)
                self.assertEqual(json.loads(result.stdout)["apiKey"], "<redacted>")
            else:
                self.assertEqual(result.returncode, 1)
                self.assertNotIn("unexpected echo", serialized)
        bad = subprocess.run([sys.executable, str(CLIENT_PATH), "--token", TOKEN], capture_output=True, text=True, timeout=5)
        self.assertEqual(bad.returncode, 2)
        self.assertNotIn(TOKEN, bad.stdout + bad.stderr)

    def test_cli_data_files_cannot_supply_request_envelopes_or_oversize_bodies(self):
        path = self.root / "data.json"
        path.write_text(json.dumps({"title": "Fixture", "body": "x" * bridge.MAX_REQUEST}))
        self.assert_code("invalid_or_oversized_json_file", lambda: bridge.json_file(path))
        self.assert_code("data_file_requires_record_data_only", lambda: self.client.create("topics", {"data": {"title": "wrong envelope"}}, "fixture-envelope-1"))
        for key in ("short", "bad\nheader", "x" * 201):
            self.assert_code("invalid_idempotency_key", lambda: self.client.create("topics", {"title": "Fixture"}, key))
        self.assertEqual(state.calls, [])


if __name__ == "__main__":
    unittest.main()
