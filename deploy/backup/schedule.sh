#!/bin/sh
# Runs backup.sh once a day at BACKUP_HOUR_UTC. A loop, not cron: busybox's
# crond starts its jobs without the container's environment, which holds
# the database's address and password. A failed night is logged, and the
# next still runs.
set -eu

hour=${BACKUP_HOUR_UTC:-3}

while true; do
  wait=$(((hour * 3600 - $(date -u +%s) % 86400 + 86400) % 86400))
  [ "$wait" -eq 0 ] && wait=86400
  echo "next backup in ${wait} s"
  sleep "$wait"
  backup.sh || echo "backup failed; the next is due tomorrow" >&2
done
