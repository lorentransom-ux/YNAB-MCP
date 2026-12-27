#!/usr/bin/env bash
# Dump the database, prove the dump restores, then upload it to a private bucket.
# Any failure exits non-zero, so the Railway run is marked failed, and leaves
# older backups untouched.
set -Eeuo pipefail
trap 'echo "BACKUP FAILED at line $LINENO" >&2' ERR

fail() { echo "BACKUP FAILED: $*" >&2; exit 1; }

for v in DATABASE_URL BACKUP_NAME S3_BUCKET S3_ENDPOINT S3_REGION S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY; do
  [ -n "${!v:-}" ] || fail "$v is not set"
done
KEEP="${BACKUP_KEEP:-30}"
[[ "$KEEP" =~ ^[1-9][0-9]*$ ]] || fail "BACKUP_KEEP must be a positive whole number"

export RCLONE_CONFIG=/dev/null
export RCLONE_CONFIG_S3_TYPE=s3 RCLONE_CONFIG_S3_PROVIDER=Other
export RCLONE_CONFIG_S3_ENDPOINT="$S3_ENDPOINT" RCLONE_CONFIG_S3_REGION="$S3_REGION"
export RCLONE_CONFIG_S3_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID"
export RCLONE_CONFIG_S3_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY"
export RCLONE_CONFIG_S3_FORCE_PATH_STYLE="${S3_FORCE_PATH_STYLE:-false}"
export RCLONE_CONFIG_S3_NO_CHECK_BUCKET=true

work="$(mktemp -d)"
cleanup() {
  [ -f "$work/pg/postmaster.pid" ] && pg_ctl -D "$work/pg" -m immediate -s stop
  rm -rf "$work"
}
trap cleanup EXIT

file="${BACKUP_NAME}-$(date -u +%Y%m%dT%H%M%SZ).dump"

# The private network can take a few seconds to come up in a new container.
for i in $(seq 1 15); do
  pg_isready -q -d "$DATABASE_URL" && break
  [ "$i" -lt 15 ] || fail "database is not reachable"
  sleep 2
done

echo "Dumping database"
pg_dump --format=custom --no-owner --no-privileges --file="$work/$file" "$DATABASE_URL"

echo "Restoring into a throwaway database to verify"
initdb -D "$work/pg" -U postgres --auth=trust --no-locale --encoding=UTF8 >/dev/null 2>"$work/initdb.log" \
  || { cat "$work/initdb.log" >&2; fail "could not start the verification database"; }
pg_ctl -D "$work/pg" -s -w -l "$work/pg.log" -o "-c listen_addresses='' -k $work" start
createdb -h "$work" -U postgres verify
pg_restore --exit-on-error --no-owner --no-privileges -h "$work" -U postgres -d verify "$work/$file"

count_tables="SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')"
live="$(psql -XAt -v ON_ERROR_STOP=1 -d "$DATABASE_URL" -c "$count_tables")"
restored="$(psql -XAt -v ON_ERROR_STOP=1 -h "$work" -U postgres -d verify -c "$count_tables")"
[ "$restored" -gt 0 ] || fail "restored database has no tables"
[ "$restored" = "$live" ] || fail "restored $restored tables but the live database has $live"

rows="$(psql -XAt -v ON_ERROR_STOP=1 -h "$work" -U postgres -d verify -c "
  SELECT coalesce(sum((xpath('/row/n/text()', query_to_xml(
    format('SELECT count(*) AS n FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint), 0)
  FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')")"
[ "$rows" -gt 0 ] || fail "restored database has no rows"

size="$(stat -c %s "$work/$file")"
echo "Uploading $file"
rclone copyto "$work/$file" "s3:$S3_BUCKET/$file"
stored="$(rclone lsf --format s "s3:$S3_BUCKET/$file")"
[ "$stored" = "$size" ] || fail "uploaded size '$stored' does not match $size"

# Prune by count, not age, so a run of failures can never empty the bucket.
rclone lsf --files-only --include "${BACKUP_NAME}-*.dump" "s3:$S3_BUCKET" | sort -r > "$work/list"
tail -n "+$((KEEP + 1))" "$work/list" | while read -r old; do
  echo "Removing old backup $old"
  rclone deletefile "s3:$S3_BUCKET/$old"
done

echo "BACKUP OK: $file size=$size tables=$restored rows=$rows"
