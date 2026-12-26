#!/usr/bin/env bash
# Thin morning wrapper: read the due plan before collecting RSS.
set -euo pipefail
export TZ=Asia/Shanghai
READER_ROOT="${READER_ROOT:-/opt/reader}"
exec "${PYTHON_BIN:-python3}" "$READER_ROOT/scripts/run_morning_plan.py" \
  --root "$READER_ROOT" --base-url "${READER_BASE_URL:-http://127.0.0.1:5588}"
