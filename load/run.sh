#!/usr/bin/env bash
# One load scenario on a fresh box (TECH_SPEC §15.3), then its results:
#
#   load/run.sh sustained|burst|kill|starvation
#
# k6 checks the targets it can see and the collector the ones in the
# database; the run exits non-zero when either misses one. Everything lands
# in load/results/<time>-<scenario>/. RATE, DURATION, PER_USER, SLOW and
# KILL_AT shorten a run to try the tooling; the targets are for the defaults.
# WORKER_CONCURRENCY and DATABASE_POOL_MAX change the box (load/ceiling.sh).
set -euo pipefail
cd "$(dirname "$0")"

scenario=${1:?usage: load/run.sh sustained|burst|kill|starvation}

case $scenario in
  sustained | kill) script=sustained ;;
  burst | starvation) script=$scenario ;;
  *)
    echo "unknown scenario: $scenario" >&2
    exit 2
    ;;
esac

run="$(date +%Y%m%d-%H%M%S)-$scenario"
out="results/$run"
compose=(docker compose -f compose.yml)

# Two accounts for every submit a second, so none sends more than half its
# 60 a minute, whatever the rate: a 429 would fail the run as a refused submit.
rate=${RATE:-50}
accounts=$((rate * 2 > 100 ? rate * 2 : 100))

# Every run starts from an empty database, so no earlier run's jobs count.
"${compose[@]}" down -v --remove-orphans
"${compose[@]}" up -d --build --wait
"${compose[@]}" run --rm -e ACCOUNTS="$accounts" seed
mkdir -p "$out"

# A run's numbers mean something only against the code they measured.
git rev-parse HEAD >"$out/commit"
if [ -n "$(git status --porcelain)" ]; then
  echo 'with uncommitted changes' >>"$out/commit"
fi

# What the run was set to; anything not listed was its default.
{
  env | grep -E '^(RATE|DURATION|PER_USER|SLOW|KILL_AT|WORKER_CONCURRENCY|DATABASE_POOL_MAX)=' || true
  echo "ACCOUNTS=$accounts"
} >"$out/settings"

# Each container's CPU and memory every 5 s, while the load runs.
(
  while true; do
    docker stats --no-stream --format '{{json .}}' $("${compose[@]}" ps -q) >>"$out/stats.jsonl"
    sleep 5
  done
) &
sampler=$!
stop_sampler() { { kill "$sampler" && wait "$sampler"; } 2>/dev/null || true; }
trap stop_sampler EXIT

if [ "$scenario" = kill ]; then
  # SIGKILL, as a crash or an OOM kill would: no shutdown hook runs, and the
  # jobs it held are left to their locks.
  (
    sleep "${KILL_AT:-300}"
    "${compose[@]}" kill -s SIGKILL worker-1
    sleep 30
    # docker, not compose: compose would honour depends_on and run the
    # migrations again in the middle of the load.
    docker start "$("${compose[@]}" ps -aq worker-1)" >/dev/null
  ) &
fi

status=0
"${compose[@]}" run --rm -e RUN_ID="$run" -e RATE -e DURATION -e PER_USER -e SLOW \
  k6 run --summary-export "results/$run/k6.json" "k6/$script.js" || status=$?
stop_sampler
"${compose[@]}" run --rm -e RUN_ID="$run" -e SCENARIO="$scenario" collect || status=$?

echo "results: load/$out"
exit $status
