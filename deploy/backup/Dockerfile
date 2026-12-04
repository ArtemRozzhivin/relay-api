# The nightly backup and its restore (11.7, TECH_SPEC §15.4). Built on the
# server's own Postgres image, so pg_dump and pg_restore match its version,
# with the AWS CLI added to carry the dump to and from the bucket.
FROM postgres:17.11-alpine
RUN apk add --no-cache aws-cli
COPY --chmod=755 backup.sh restore.sh schedule.sh /usr/local/bin/
# The Postgres image stops with SIGINT, which the shell holds until its
# sleep ends, up to a day away, so every stop waited out Docker's timeout and
# ended in a kill. SIGTERM ends it at once.
STOPSIGNAL SIGTERM
USER postgres
CMD ["schedule.sh"]
