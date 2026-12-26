#!/bin/sh
# Fixed production runner command. Inherited secret files are readonly mounts;
# values do not appear in arguments or environment. The runner checks its native
# gate before reading either descriptor. No fallback to the rehearsal CLI.
set -eu
exec 3</run/reader-production-secrets/master
exec 4</run/reader-production-secrets/database
exec /usr/local/bin/node /app/release/scripts/private-production-runner.js
