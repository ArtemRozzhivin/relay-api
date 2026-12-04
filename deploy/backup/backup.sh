#!/bin/sh
# One dump of the database PG* names, streamed to the bucket under backups/
# and named by the UTC time it began. Custom format: compressed, and
# pg_restore can read it back.
#
#   docker compose exec backup backup.sh    # one now, before a risky release
set -eu -o pipefail

key="backups/relay-$(date -u +%Y%m%dT%H%M%SZ).dump"
started=$(date +%s)

# A dump that fails halfway still ends the stream, and S3 would keep what
# arrived; a backup that cannot be restored is worse than none, so it goes.
if ! pg_dump --format=custom --no-owner --no-privileges |
  aws s3 cp - "s3://${S3_BUCKET}/${key}" --only-show-errors; then
  aws s3 rm "s3://${S3_BUCKET}/${key}" --only-show-errors || true
  echo "backup failed: nothing kept" >&2
  exit 1
fi

size=$(aws s3api head-object --bucket "$S3_BUCKET" --key "$key" \
  --query ContentLength --output text)
echo "backup: s3://${S3_BUCKET}/${key}, ${size} bytes, $(($(date +%s) - started)) s"
