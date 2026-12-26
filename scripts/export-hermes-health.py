#!/usr/bin/env python3
"""Read one or more explicitly selected Hermes cron jobs; never modify their config."""
import argparse
import json
import os
from pathlib import Path
import re
import sys
from datetime import datetime, timezone

JOB_ID = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$")


def timestamp(value):
    if value is None or value == "":
        return None
    if not isinstance(value, str) or len(value) > 80:
        raise ValueError("Invalid cron timestamp")
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise ValueError("Cron timestamp must contain its timezone")
    return result.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def export_job(row):
    identifier = row.get("id")
    if not isinstance(identifier, str) or not JOB_ID.fullmatch(identifier):
        raise ValueError("Invalid selected cron job identifier")
    if not isinstance(row.get("enabled"), bool):
        raise ValueError("Selected cron job has no explicit enabled state")
    raw_status = row.get("last_status")
    last_status = "ok" if raw_status in ("ok", "success", "completed") else "failed" if raw_status in ("failed", "error", "failure") else "running" if raw_status == "running" else "unknown"
    state = row.get("state")
    if state not in ("scheduled", "running", "paused", "disabled", "failed", "idle"):
        state = "unknown"
    last_attempt = timestamp(row.get("last_run_at"))
    explicit_success = timestamp(row.get("last_success_at"))
    last_success = explicit_success or (last_attempt if last_status == "ok" else None)
    failures = row.get("failure_streak", 0)
    if isinstance(failures, bool) or not isinstance(failures, int) or not 0 <= failures <= 100000:
        raise ValueError("Invalid cron failure streak")
    raw_schedule = row.get("schedule") if isinstance(row.get("schedule"), dict) else {}
    kind = raw_schedule.get("kind")
    if kind not in ("cron", "interval", "once"):
        kind = "unknown"
    expression = raw_schedule.get("expr")
    if not isinstance(expression, str) or not re.fullmatch(r"[a-zA-Z0-9*/,#?._:+@ -]{1,120}", expression):
        expression = None
    zone = raw_schedule.get("timezone") or raw_schedule.get("tz")
    if not isinstance(zone, str) or not re.fullmatch(r"[a-zA-Z0-9_+./-]{1,80}", zone):
        zone = None
    reason = "job_paused" if not row["enabled"] or state in ("paused", "disabled") else "last_run_failed" if last_status == "failed" or failures else "running" if state == "running" else "scheduled" if state == "scheduled" else "unknown"
    return {
        "jobId": identifier, "enabled": row["enabled"], "state": state,
        "lastStatus": last_status, "lastAttemptAt": last_attempt,
        "lastSuccessAt": last_success, "nextRunAt": timestamp(row.get("next_run_at")),
        "failureStreak": failures, "reasonCode": reason,
        "schedule": {"kind": kind, "expression": expression, "timezone": zone},
        "evidence": {
            "lastAttemptField": "last_run_at",
            "lastSuccessBasis": "last_success_at" if explicit_success else "last_status=ok at last_run_at" if last_success else "not_recorded",
            "nextRunField": "next_run_at",
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--job-id", action="append", required=True, help="Exact Hermes cron job ID; repeat to select several jobs")
    parser.add_argument("--jobs-file", type=Path, default=Path.home() / ".hermes/cron/jobs.json")
    parser.add_argument("--output", type=Path, help="Explicit destination; omitted means sanitized JSON to stdout")
    parser.add_argument("--host-label", default="hermes-host", help="Non-secret source label")
    parser.add_argument("--max-age-seconds", type=int, default=900)
    parser.add_argument("--historical", action="store_true", help="Archive evidence; the workbench must not treat it as a live schedule")
    args = parser.parse_args()
    if len(args.job_id) > 20 or len(set(args.job_id)) != len(args.job_id) or not all(JOB_ID.fullmatch(value) for value in args.job_id):
        parser.error("Select 1 to 20 distinct exact job IDs")
    if not 60 <= args.max_age_seconds <= 86400:
        parser.error("max-age-seconds must be between 60 and 86400")
    if not re.fullmatch(r"[a-zA-Z0-9._:-]{1,120}", args.host_label):
        parser.error("host-label must be a non-secret short identifier")
    try:
        source = args.jobs_file.expanduser()
        with source.open("rb") as stream:
            content = stream.read(20_000_001)
        if len(content) > 20_000_000:
            raise ValueError("Cron configuration exceeds the read limit")
        payload = json.loads(content)
        rows = payload.get("jobs") if isinstance(payload, dict) else payload
        if isinstance(rows, dict):
            rows = [dict(value, id=value.get("id", key)) for key, value in rows.items() if isinstance(value, dict)]
        if not isinstance(rows, list):
            raise ValueError("Cron configuration has no jobs collection")
        selected = []
        for requested in args.job_id:
            matches = [row for row in rows if isinstance(row, dict) and row.get("id") == requested]
            if len(matches) != 1:
                raise ValueError("An explicitly selected cron job is missing or duplicated")
            selected.append(export_job(matches[0]))
        result = {
            "version": 1, "producer": "hermes-cron",
            "observedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "maxAgeSeconds": args.max_age_seconds,
            "captureMode": "historical" if args.historical else "live",
            "source": {"type": "hermes-cron-file", "path": str(source), "host": args.host_label,
                       "updatedAt": datetime.fromtimestamp(source.stat().st_mtime, timezone.utc).isoformat().replace("+00:00", "Z")},
            "jobs": selected,
        }
        encoded = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
        if args.output:
            destination = args.output.expanduser()
            if destination.resolve() == source.resolve():
                raise ValueError("Output must not replace the cron configuration")
            destination.parent.mkdir(parents=True, exist_ok=True)
            temporary = destination.with_name(destination.name + ".tmp-" + str(os.getpid()))
            try:
                with temporary.open("x", encoding="utf-8") as stream:
                    if os.name != "nt":
                        os.fchmod(stream.fileno(), 0o600)
                    stream.write(encoded)
                os.replace(temporary, destination)
            finally:
                if temporary.exists():
                    temporary.unlink()
        else:
            sys.stdout.write(encoded)
    except (OSError, ValueError, TypeError, KeyError):
        # Raw parser exceptions or job values can contain prompts/credentials. Never echo them.
        sys.stderr.write("Hermes health export failed; check the selected job IDs, configuration format and explicit output path.\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
