#!/usr/bin/env python3
"""Restricted terminal/file REST client for the single Hermes workbench identity."""
from __future__ import annotations

import argparse
import datetime as dt
import http.client
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import ssl
import stat
import sys
import time
import urllib.parse

READ_KINDS = ("accounts", "sources", "articles", "topics", "projects", "variants", "metrics", "analyses", "tasks")
WRITE_KINDS = ("articles", "topics", "projects", "variants", "metrics", "analyses", "tasks")
ROLES = ("reader-digest", "content-ops", "x-ops")
STATUSES = ("ok", "success", "completed", "ready", "running", "failed", "error", "blocked", "paused", "disabled", "queued", "pending", "waiting", "scheduled", "idle", "no_new_content", "cancelled", "unknown")
MAX_REQUEST = 1_500_000
MAX_RESPONSE = 2_000_000
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9:._-]{0,127}\Z")
KEY = re.compile(r"[A-Za-z0-9][A-Za-z0-9:._/-]{7,199}\Z")
SECRET = re.compile(r"(?:(?:x(?:goog)?)?apikey|(?:xauth)?token|accesstoken|refreshtoken|bearertoken|clientsecret|secretkey|password|(?:proxy)?authorization|secret|secrets)\Z", re.I)
REPORT_FIELDS = {"title", "type", "role", "status", "observedAt", "captureMode", "message", "range", "trigger", "outputSummary", "outputs", "lastAttemptAt", "lastSuccessAt", "startedAt", "finishedAt", "nextRunAt", "maxAgeSeconds", "failureStreak", "retryCount", "state", "enabled", "reasonCode", "producer", "jobId", "lastStatus", "hermesHealth"}


class BridgeError(Exception):
    """Only fixed codes and HTTP statuses may reach terminal output."""
    def __init__(self, code: str, status: int | None = None):
        super().__init__(code)
        self.code, self.status = code, status


def fail(code: str):
    raise BridgeError(code)


def bounded_integer(value, minimum, maximum, code):
    if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
        fail(code)
    return value


def identifier(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        fail("invalid_record_id")
    return value


def idempotency(value, role=None):
    if not isinstance(value, str) or not KEY.fullmatch(value):
        fail("invalid_idempotency_key")
    result = ("hermes:" + role + ":" if role else "") + value
    if len(result) > 200:
        fail("invalid_idempotency_key")
    return result


def business_date(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        fail("invalid_business_date")
    try:
        if dt.date.fromisoformat(value).isoformat() != value:
            fail("invalid_business_date")
    except ValueError:
        fail("invalid_business_date")
    return value


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})", value):
        fail("invalid_report_timestamp")
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            fail("invalid_report_timestamp")
    except ValueError:
        fail("invalid_report_timestamp")
    return value


def json_file(path, limit=MAX_REQUEST):
    try:
        path = Path(path)
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            fail("invalid_or_oversized_json_file")
        raw = path.read_bytes()
        if len(raw) > limit:
            fail("invalid_or_oversized_json_file")
        value = json.loads(raw.decode("utf-8"), parse_constant=lambda _value: fail("invalid_json_number"))
    except BridgeError:
        raise
    except (OSError, UnicodeError, ValueError, TypeError):
        fail("invalid_json_file")
    if not isinstance(value, dict):
        fail("json_object_required")
    return value


def base_address(value):
    if not isinstance(value, str) or len(value) > 2000 or any(ord(char) <= 32 for char in value) or "\\" in value:
        fail("invalid_base_url")
    try:
        parts = urllib.parse.urlsplit(value)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment or parts.path not in ("", "/"):
            fail("invalid_base_url")
        if parts.port is not None and not 1 <= parts.port <= 65535:
            fail("invalid_base_url")
        if parts.scheme == "http":
            try:
                loopback = ipaddress.ip_address(parts.hostname).is_loopback
            except ValueError:
                loopback = parts.hostname.lower() == "localhost"
            if not loopback:
                fail("http_requires_loopback")
    except (ValueError, UnicodeError):
        fail("invalid_base_url")
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, "", "", ""))


def credential_file(path):
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or not 35 <= info.st_size <= 300:
            fail("invalid_token_file")
        if os.name != "nt" and (info.st_mode & 0o077 or info.st_uid != os.geteuid()):
            fail("token_file_permissions")
        raw = path.read_bytes()
        if len(raw) > 300:
            fail("invalid_token_file")
        token = raw.decode("ascii").strip()
    except BridgeError:
        raise
    except (OSError, UnicodeError):
        fail("invalid_token_file")
    if not re.fullmatch(r"rwb_[A-Za-z0-9_-]{32,128}", token):
        fail("invalid_token_file")
    return token


def load_config(path):
    if not path:
        fail("config_required_for_network_command")
    config_path = Path(path).absolute()
    value = json_file(config_path, 16_000)
    if set(value) - {"base_url", "token_file", "timeout_seconds"} or not {"base_url", "token_file"} <= set(value):
        fail("invalid_config_fields")
    base = base_address(value.get("base_url"))
    token_path = value.get("token_file")
    if not isinstance(token_path, str) or not token_path or len(token_path) > 4000:
        fail("invalid_token_file")
    token_path = Path(token_path)
    if not token_path.is_absolute():
        token_path = config_path.parent / token_path
    timeout = bounded_integer(value.get("timeout_seconds", 20), 1, 60, "invalid_timeout")
    return base, credential_file(token_path), timeout


def validate_data(data, token="", depth=0):
    if depth > 18:
        fail("data_too_deep")
    if isinstance(data, dict):
        for key, value in data.items():
            if not isinstance(key, str) or SECRET.fullmatch(re.sub(r"[-_]", "", key)) or key in ("__proto__", "constructor", "prototype") or key.startswith("_publication"):
                fail("credential_or_reserved_field_not_allowed")
            if token and token in key:
                fail("credential_in_data_not_allowed")
            validate_data(value, token, depth + 1)
    elif isinstance(data, list):
        if len(data) > 10000:
            fail("data_too_many_items")
        for value in data:
            validate_data(value, token, depth + 1)
    elif isinstance(data, str):
        if token and token in data:
            fail("credential_in_data_not_allowed")
    elif isinstance(data, float) and not math.isfinite(data):
        fail("invalid_json_number")
    elif data is not None and not isinstance(data, (bool, int, float)):
        fail("invalid_data")


def record_data(kind, data, token="", creating=False, for_report=False):
    if kind not in WRITE_KINDS or not isinstance(data, dict):
        fail("record_kind_not_writable")
    validate_data(data, token)
    if any(key in data for key in ("reportedBy", "reportedByName", "actorId", "actorName")):
        fail("actor_is_server_assigned")
    if any(key in data for key in ("data", "revision")):
        fail("data_file_requires_record_data_only")
    if kind == "tasks" and data.get("type") == "publish":
        fail("publishing_not_supported")
    if kind == "tasks" and data.get("type") == "agent-run" and not for_report:
        fail("use_report_command_for_agent_runs")
    if creating:
        if kind in ("articles", "topics", "projects", "tasks") and (not isinstance(data.get("title"), str) or not data["title"].strip()):
            fail("record_title_required")
        if kind == "variants" and (not isinstance(data.get("projectId"), str) or not data.get("projectId") or not isinstance(data.get("platform"), str) or not data.get("platform")):
            fail("variant_project_and_platform_required")
        if kind == "metrics" and (not isinstance(data.get("accountId"), str) or not data.get("accountId")):
            fail("metric_account_required")
    return data


def report_data(role, data, token=""):
    if role not in ROLES or set(data) - REPORT_FIELDS:
        fail("invalid_report_fields")
    if data.get("type", "agent-run") != "agent-run" or data.get("role", role) != role:
        fail("report_role_mismatch")
    if data.get("status") not in STATUSES or data.get("captureMode") not in ("live", "historical"):
        fail("explicit_report_status_and_capture_mode_required")
    timestamp(data.get("observedAt"))
    for key in ("lastAttemptAt", "lastSuccessAt", "startedAt", "finishedAt", "nextRunAt"):
        if key in data and data[key] is not None:
            timestamp(data[key])
    for key in ("maxAgeSeconds", "failureStreak", "retryCount"):
        if key in data:
            bounded_integer(data[key], 60 if key == "maxAgeSeconds" else 0, 86400 if key == "maxAgeSeconds" else 100000, "invalid_report_count_or_freshness")
    result = {**data, "type": "agent-run", "role": role}
    return record_data("tasks", result, token, creating=True, for_report=True)


def redact(value, token):
    if isinstance(value, dict):
        return {key.replace(token, "<redacted>") if token else key: "<redacted>" if SECRET.fullmatch(re.sub(r"[-_]", "", key)) else redact(item, token) for key, item in value.items()}
    if isinstance(value, list):
        return [redact(item, token) for item in value]
    return value.replace(token, "<redacted>") if isinstance(value, str) and token else value


def allowed_request(path, method):
    """Reject even accidental internal requests outside the CLI's fixed REST surface."""
    if not isinstance(path, str) or any(ord(char) <= 32 for char in path) or "\\" in path:
        fail("endpoint_not_allowed")
    parts = urllib.parse.urlsplit(path)
    if parts.scheme or parts.netloc or parts.fragment:
        fail("endpoint_not_allowed")
    pairs = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    query = dict(pairs)
    if len(query) != len(pairs):
        fail("endpoint_not_allowed")
    if parts.path == "/api/workbench/health" and method == "GET" and not query:
        return
    if parts.path in ("/api/workbench/article-topic", "/api/workbench/topic-project", "/api/workbench/analysis-action", "/api/workbench/metric-correction") and method == "POST" and not query:
        return
    if parts.path == "/api/topics" and method == "GET" and query.get("collectionDue") == "1" and set(query) <= {"collectionDue", "date", "topic"} and "date" in query:
        business_date(query["date"])
        if "topic" not in query or re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", query["topic"]):
            return
    segments = parts.path.split("/")
    if len(segments) in (5, 6) and segments[:4] == ["", "api", "workbench", "records"] and segments[4] in READ_KINDS:
        kind = segments[4]
        if len(segments) == 5:
            if method == "GET" and set(query) <= {"limit", "offset", "q"}:
                return
            if method == "POST" and kind in WRITE_KINDS and not query:
                return
        elif ID.fullmatch(segments[5]) and not query and (method == "GET" or method == "PATCH" and kind in WRITE_KINDS):
            return
    fail("endpoint_not_allowed")


class WorkbenchClient:
    def __init__(self, base_url, token, timeout=20):
        self.base_url, self.token, self.timeout = base_address(base_url), token, timeout

    def _request(self, path, method="GET", payload=None, idempotency_key=None):
        allowed_request(path, method)
        if self.token and (self.token in path or idempotency_key is not None and self.token in idempotency_key):
            fail("credential_in_url_or_receipt_key_not_allowed")
        raw = None if payload is None else json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
        if raw is not None and len(raw) > MAX_REQUEST:
            fail("request_too_large")
        parts = urllib.parse.urlsplit(self.base_url)
        connection_type = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
        options = {"timeout": self.timeout}
        if parts.scheme == "https":
            options["context"] = ssl.create_default_context()
        connection = connection_type(parts.hostname, parts.port, **options)
        deadline, response = time.monotonic() + self.timeout, None
        headers = {"Authorization": "Bearer " + self.token, "Accept": "application/json", "Accept-Encoding": "identity", "User-Agent": "ReaderHermesBridge/1"}
        if raw is not None:
            headers["Content-Type"] = "application/json"
        if idempotency_key is not None:
            headers["Idempotency-Key"] = idempotency_key
        try:
            connection.connect()
            sock = connection.sock
            sock.settimeout(max(.001, deadline - time.monotonic()))
            connection.request(method, path, body=raw, headers=headers)
            sock.settimeout(max(.001, deadline - time.monotonic()))
            response = connection.getresponse()
            if 300 <= response.status < 400:
                raise BridgeError("redirect_not_allowed", response.status)
            if not 200 <= response.status < 300:
                raise BridgeError("http_error", response.status)
            declared = response.getheader("Content-Length")
            if declared and (not declared.isdigit() or int(declared) > MAX_RESPONSE):
                fail("response_too_large")
            if response.getheader("Content-Encoding", "identity").lower() not in ("", "identity"):
                fail("compressed_response_not_supported")
            if response.getheader("Content-Type", "").split(";", 1)[0].lower() != "application/json":
                fail("json_response_required")
            chunks, total = [], 0
            while True:
                if response.isclosed():
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    fail("network_timeout")
                sock.settimeout(remaining)
                part = response.read1(min(65536, MAX_RESPONSE + 1 - total))
                if not part:
                    break
                total += len(part)
                if total > MAX_RESPONSE:
                    fail("response_too_large")
                chunks.append(part)
            try:
                result = json.loads(b"".join(chunks).decode("utf-8"), parse_constant=lambda _value: fail("invalid_json_response"))
            except (ValueError, UnicodeError):
                fail("invalid_json_response")
            if not isinstance(result, dict):
                fail("json_object_response_required")
            return result
        except BridgeError:
            raise
        except (TimeoutError, OSError, http.client.HTTPException, ValueError):
            fail("network_or_protocol_error")
        finally:
            if response is not None:
                response.close()
            connection.close()

    def list(self, kind, limit=50, offset=0, query=None):
        if kind not in READ_KINDS:
            fail("record_kind_not_readable")
        bounded_integer(limit, 1, 2000, "invalid_limit")
        bounded_integer(offset, 0, 10_000_000, "invalid_offset")
        params = {"limit": str(limit), "offset": str(offset)}
        if query is not None:
            if not isinstance(query, str) or len(query) > 200:
                fail("invalid_query")
            params["q"] = query
        return self._request("/api/workbench/records/" + kind + "?" + urllib.parse.urlencode(params))

    def get(self, kind, record_id):
        if kind not in READ_KINDS:
            fail("record_kind_not_readable")
        return self._request("/api/workbench/records/" + kind + "/" + identifier(record_id))

    def create(self, kind, data, key):
        return self._request("/api/workbench/records/" + kind, "POST", {"data": record_data(kind, data, self.token, creating=True)}, idempotency(key))

    def attest_metric(self, payload, key):
        """Record a bounded exact-input attestation for an already saved snapshot."""
        if not isinstance(payload, dict) or set(payload) != {"id", "revision", "expectedAccountRevision", "reason", "data", "numericInputs"}:
            fail("invalid_metric_attestation")
        identifier(payload["id"])
        bounded_integer(payload["revision"], 1, 2_147_483_647, "invalid_revision")
        bounded_integer(payload["expectedAccountRevision"], 1, 2_147_483_647, "invalid_revision")
        validate_data(payload, self.token)
        return self._request("/api/workbench/metric-correction", "POST", payload, idempotency(key))

    def update(self, kind, record_id, data, revision):
        record_data(kind, data, self.token)
        bounded_integer(revision, 1, 2_147_483_647, "invalid_revision")
        if kind == "tasks":
            previous = self.get(kind, record_id)
            item = previous.get("item")
            if not isinstance(item, dict) or not isinstance(item.get("data"), dict):
                fail("invalid_record_response")
            if item["data"].get("type") == "publish":
                fail("publishing_not_supported")
            if item["data"].get("type") == "agent-run":
                fail("use_report_command_for_agent_runs")
        return self._request("/api/workbench/records/" + kind + "/" + identifier(record_id), "PATCH", {"data": data, "revision": revision})

    def report(self, role, data, *, key=None, record_id=None, revision=None):
        data = report_data(role, data, self.token)
        if record_id:
            if key is not None:
                fail("report_create_or_update_required")
            bounded_integer(revision, 1, 2_147_483_647, "invalid_revision")
            previous = self.get("tasks", record_id)
            item = previous.get("item")
            if not isinstance(item, dict) or not isinstance(item.get("data"), dict):
                fail("invalid_record_response")
            old = item["data"]
            if old.get("type") != "agent-run" or old.get("role") != role:
                fail("report_role_mismatch")
            return self._request("/api/workbench/records/tasks/" + identifier(record_id), "PATCH", {"data": data, "revision": revision})
        if revision is not None or key is None:
            fail("report_create_or_update_required")
        return self._request("/api/workbench/records/tasks", "POST", {"data": data}, idempotency(key, role))

    def start_article_topic(self, article_id, revision):
        # This bounded business operation reads authoritative server data and
        # shares the website/MCP concurrency protocol; it does not invoke AI.
        payload = {"articleId": identifier(article_id),
                   "revision": bounded_integer(revision, 1, 2_147_483_647, "invalid_revision")}
        validate_data(payload, self.token)
        return self._request("/api/workbench/article-topic", "POST", payload)

    def start_topic_project(self, topic_id, revision, mark_creating=False):
        if not isinstance(mark_creating, bool):
            fail("invalid_mark_creating")
        payload = {"topicId": identifier(topic_id),
                   "revision": bounded_integer(revision, 1, 2_147_483_647, "invalid_revision"),
                   "markCreating": mark_creating}
        validate_data(payload, self.token)
        return self._request("/api/workbench/topic-project", "POST", payload)

    def derive_analysis(self, data):
        # Only the server's named business action is exposed, with an explicit
        # immutable analysis revision and an idempotency key supplied by caller.
        allowed = {"analysisId", "revision", "target", "title", "reason", "content", "accountId", "idempotencyKey"}
        required = {"analysisId", "revision", "target", "title", "reason", "idempotencyKey"}
        if not isinstance(data, dict) or set(data) - allowed or not required <= set(data):
            fail("invalid_analysis_action")
        identifier(data["analysisId"])
        bounded_integer(data["revision"], 1, 2_147_483_647, "invalid_revision")
        if data["target"] not in ("topic", "project", "task"):
            fail("invalid_analysis_target")
        for field, maximum in (("title", 1000), ("reason", 4000)):
            if not isinstance(data[field], str) or not data[field].strip() or len(data[field]) > maximum:
                fail("invalid_analysis_action")
        if "content" in data and (not isinstance(data["content"], str) or len(data["content"]) > 60000):
            fail("invalid_analysis_action")
        if "accountId" in data:
            identifier(data["accountId"])
        idempotency(data["idempotencyKey"])
        validate_data(data, self.token)
        return self._request("/api/workbench/analysis-action", "POST", data)

    def collection_plan(self, date, topic=None):
        params = {"date": business_date(date)}
        if topic is not None:
            if not isinstance(topic, str) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", topic) or len(topic) > 80:
                fail("invalid_topic_slug")
            params["topic"] = topic
        result = self._request("/api/topics?collectionDue=1&" + urllib.parse.urlencode(params))
        if result.get("date") != date or result.get("timezone") != "Asia/Shanghai" or result.get("force") is not False or not isinstance(result.get("topics"), list) or not isinstance(result.get("plan"), list):
            fail("unexpected_collection_plan")
        if len(result["topics"]) > 1000 or len(result["plan"]) > 1000:
            fail("unexpected_collection_plan")
        seen = set()
        for topic in result["topics"]:
            if not isinstance(topic, dict) or topic.get("date") != date or topic.get("eligible") is not True or topic.get("enabled") is not True or topic.get("forced") is not False:
                fail("ineligible_collection_plan")
            slug, interval = topic.get("slug"), topic.get("collection_interval_days")
            if not isinstance(slug, str) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug) or len(slug) > 80 or slug in seen or not isinstance(topic.get("query_hints"), str):
                fail("unexpected_collection_plan")
            bounded_integer(interval, 1, 365, "unexpected_collection_plan")
            seen.add(slug)
        return result

    def health(self):
        return self._request("/api/workbench/health")


class SafeParser(argparse.ArgumentParser):
    def error(self, _message):
        # argparse's default error includes arbitrary supplied credential-like arguments.
        self.exit(2, '{"ok":false,"code":"invalid_arguments_use_help_no_command_line_credentials"}\n')


def argument_parser():
    parser = SafeParser(description=__doc__)
    parser.add_argument("--config", help="Owner-approved JSON configuration path; never a token argument")
    commands = parser.add_subparsers(dest="command", parser_class=SafeParser)
    commands.add_parser("plan", help="Print local capabilities without reading config or contacting any service")
    listing = commands.add_parser("list")
    listing.add_argument("kind", choices=READ_KINDS)
    listing.add_argument("--limit", type=int, default=50)
    listing.add_argument("--offset", type=int, default=0)
    listing.add_argument("--query")
    get = commands.add_parser("get")
    get.add_argument("kind", choices=READ_KINDS)
    get.add_argument("id")
    create = commands.add_parser("create")
    create.add_argument("kind", choices=WRITE_KINDS)
    create.add_argument("--data-file", required=True)
    create.add_argument("--idempotency-key", required=True)
    update = commands.add_parser("update")
    update.add_argument("kind", choices=WRITE_KINDS)
    update.add_argument("id")
    update.add_argument("--data-file", required=True)
    update.add_argument("--revision", type=int, required=True)
    report = commands.add_parser("report")
    report.add_argument("--role", choices=ROLES, required=True)
    report.add_argument("--data-file", required=True)
    group = report.add_mutually_exclusive_group(required=True)
    group.add_argument("--id")
    group.add_argument("--idempotency-key")
    report.add_argument("--revision", type=int)
    article_topic = commands.add_parser("start-article-topic", help="Create or reuse the default topic for an article revision")
    article_topic.add_argument("article_id")
    article_topic.add_argument("--revision", type=int, required=True)
    topic_project = commands.add_parser("start-topic-project", help="Create or reuse a project from a topic revision")
    topic_project.add_argument("topic_id")
    topic_project.add_argument("--revision", type=int, required=True)
    topic_project.add_argument("--mark-creating", action="store_true", help="Request the separate topic state update when allowed")
    derive = commands.add_parser("derive-analysis", help="Create a sourced topic, project or task from an analysis revision")
    derive.add_argument("--data-file", required=True)
    collection = commands.add_parser("collection-plan")
    collection.add_argument("--date", required=True)
    collection.add_argument("--topic")
    commands.add_parser("health")
    return parser


def local_plan():
    return {"mode": "plan-only", "networkUsed": False, "configurationLoaded": False, "roles": list(ROLES), "readableKinds": list(READ_KINDS), "writableKinds": list(WRITE_KINDS), "publishingSupported": False, "credentialAdministrationSupported": False, "collectionPlanRoute": "/api/topics?collectionDue=1&date=YYYY-MM-DD", "businessActions": ["start-article-topic", "start-topic-project", "derive-analysis"], "workflowOwner": "one Owner-authorized Hermes identity; roles are workflows, not separate clients"}


def main(argv=None):
    args = argument_parser().parse_args(argv)
    if args.command in (None, "plan"):
        print(json.dumps(local_plan(), ensure_ascii=False))
        return 0
    try:
        base, token, timeout = load_config(args.config)
        client = WorkbenchClient(base, token, timeout)
        if args.command == "list":
            result = client.list(args.kind, args.limit, args.offset, args.query)
        elif args.command == "get":
            result = client.get(args.kind, args.id)
        elif args.command == "create":
            result = client.create(args.kind, json_file(args.data_file), args.idempotency_key)
        elif args.command == "update":
            result = client.update(args.kind, args.id, json_file(args.data_file), args.revision)
        elif args.command == "report":
            result = client.report(args.role, json_file(args.data_file), key=args.idempotency_key, record_id=args.id, revision=args.revision)
        elif args.command == "start-article-topic":
            result = client.start_article_topic(args.article_id, args.revision)
        elif args.command == "start-topic-project":
            result = client.start_topic_project(args.topic_id, args.revision, args.mark_creating)
        elif args.command == "derive-analysis":
            result = client.derive_analysis(json_file(args.data_file))
        elif args.command == "collection-plan":
            result = client.collection_plan(args.date, args.topic)
        else:
            result = client.health()
        # ASCII JSON avoids Windows console encoding failures after a successful write.
        print(json.dumps(redact(result, token), ensure_ascii=True, allow_nan=False))
        return 0
    except BridgeError as error:
        print(json.dumps({"ok": False, "code": error.code, **({"status": error.status} if error.status is not None else {})}), file=sys.stderr)
        return 1
    except Exception:
        print('{"ok":false,"code":"bridge_internal_error"}', file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
