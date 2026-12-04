#!/bin/sh
# Restores one backup into the database PG* names: the newest, or one named
# by its key. That database must be empty: a restore over existing tables
# stops at the first one, rather than mixing two states of the data.
#
#   restore.sh latest
#   restore.sh backups/relay-20261205T030000Z.dump
set -eu -o pipefail

key=${1:?name a key under backups/, or latest}

if [ "$key" = latest ]; then
  newest=$(aws s3 ls "s3://${S3_BUCKET}/backups/" | awk '{print $4}' | sort | tail -n 1)
  [ -n "$newest" ] || { echo "no backup under s3://${S3_BUCKET}/backups/" >&2; exit 1; }
  key="backups/${newest}"
fi

started=$(date +%s)
aws s3 cp "s3://${S3_BUCKET}/${key}" - --only-show-errors |
  pg_restore --no-owner --no-privileges --exit-on-error --dbname="$PGDATABASE"
echo "restored: ${key} into ${PGDATABASE} on ${PGHOST}, $(($(date +%s) - started)) s"
