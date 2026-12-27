# Nightly database backup. Runs as a Railway cron service, separate from the app.
# Keep the Postgres major version equal to (or newer than) the live database's.
# Images are pinned by digest; Dependabot opens a PR when a newer one is published.
FROM rclone/rclone:1.76.1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134 AS rclone

FROM postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY --from=rclone /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY backup.sh /usr/local/bin/backup.sh
USER postgres
ENTRYPOINT []
CMD ["bash", "/usr/local/bin/backup.sh"]
