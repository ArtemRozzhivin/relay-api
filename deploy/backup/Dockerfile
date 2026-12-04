# The nightly backup and its restore (11.7, TECH_SPEC §15.4). Built on the
# server's own Postgres image, so pg_dump and pg_restore match its version,
# with the AWS CLI added to carry the dump to and from the bucket.
FROM postgres:17.11-alpine
RUN apk add --no-cache aws-cli
COPY --chmod=755 backup.sh restore.sh schedule.sh /usr/local/bin/
USER postgres
CMD ["schedule.sh"]
