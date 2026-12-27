# Database backup

Nightly Railway cron service (`db-backup`), separate from the app. It dumps
Postgres over the private network, restores the dump into a throwaway database
inside the container to prove it works, then uploads it to the private
`db-backups` bucket. It keeps the newest 30 (`BACKUP_KEEP`).

A successful run ends its log with `BACKUP OK`. Any problem logs
`BACKUP FAILED`, exits non-zero and leaves older backups alone.

The service deploys from `main`, and only when something in `backup/` changes.
After changing this folder, check that the next run still logs `BACKUP OK`.

## Restore

Download a `.dump` file from the bucket in the Railway dashboard. Restore into
an **empty** database first and check it before touching production:

```zsh
pg_restore --exit-on-error --no-owner --no-privileges -d "$TARGET_DATABASE_URL" ynab-mcp-YYYYMMDDTHHMMSSZ.dump
```

Use `pg_restore` 18 or newer. Keep the database private: do not add a public
TCP proxy to restore.
