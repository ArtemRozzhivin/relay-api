#!/usr/bin/env bash
# The ceiling (TECH_SPEC §15.3, 10.5): the sustained scenario's targets at
# rising rates, each for two minutes on a fresh box, until one is missed. The
# ceiling is the last rate that met them all.
#
#   load/ceiling.sh 50 75 100 125
#   WORKER_CONCURRENCY=20 load/ceiling.sh 100 150 200 250 300
#
# The run that misses is kept like the others: where the excess went is what
# it is for.
set -euo pipefail
cd "$(dirname "$0")"

if [ $# -eq 0 ]; then
  echo 'usage: load/ceiling.sh <submits a second>...' >&2
  exit 2
fi

export DURATION=${DURATION:-2m}
ceiling=none

for rate in "$@"; do
  if RATE=$rate ./run.sh sustained; then
    ceiling=$rate
  else
    echo "missed at $rate a second"
    break
  fi
done

echo "ceiling: $ceiling a second, at WORKER_CONCURRENCY=${WORKER_CONCURRENCY:-5}, DATABASE_POOL_MAX=${DATABASE_POOL_MAX:-10}"
