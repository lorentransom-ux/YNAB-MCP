# Nightly database backup. Runs as a Railway cron service, separate from the app.
# Keep the Postgres major version equal to (or newer than) the live database's.
FROM rclone/rclone:1.76.1 AS rclone

FROM postgres:18-alpine
COPY --from=rclone /usr/local/bin/rclone /usr/local/bin/rclone
COPY --from=rclone /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY backup.sh /usr/local/bin/backup.sh
USER postgres
ENTRYPOINT []
CMD ["bash", "/usr/local/bin/backup.sh"]
