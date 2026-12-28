#!/usr/bin/env bash
# Prints production app logs (JSON lines). Arguments are passed to journalctl.
#
#   npm run -s prod:logs -- --since "1 hour ago"
#   npm run -s prod:logs -- --grep strava -n 50
#   npm run -s prod:logs -- -f
set -euo pipefail

if [ $# -eq 0 ]; then
  set -- -n 100
fi

# ssh joins its arguments with spaces, so quote them for the remote shell
exec ssh box "journalctl CONTAINER_NAME=plantopo --no-pager -o cat$(printf ' %q' "$@")"
