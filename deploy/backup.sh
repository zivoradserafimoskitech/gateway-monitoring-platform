#!/bin/sh
# Copies everything a running platform consists of into one folder. It goes on
# working meanwhile.
#
#   sh deploy/backup.sh /var/backups/volttrade [days to keep, 14]
#
#   platform.sql.gz   MySQL: organizations, people, devices, settings, alarms
#   telemetry.dump    TimescaleDB: the measurements
#   broker.tar.gz     EMQX: the accounts of the gateways
#   settings.tar.gz   .env and the certificates
#
# The folder holds every secret of the platform. Keep it where only the people
# who run it can read it, and not on this machine alone.
# Back with deploy/restore.sh. More: docs/runbook-backup-dr.md
set -eu
cd "$(dirname "$0")/.."
umask 077

root=${1:?usage: sh deploy/backup.sh <folder> [days to keep]}
keep=${2:-14}
compose=${COMPOSE:-docker compose -f docker-compose.prod.yml}

name=$(date -u +%Y-%m-%dT%H%M%SZ)
new="$root/$name.unfinished"
mkdir -p "$new"
trap 'echo "backup FAILED; what there is of it is in $new" >&2' EXIT

elsewhere() { # Is this database one that runs outside the stack?
  grep -q "^$1=." .env && echo "$1 is set in .env: that database is not copied here, back it up where it runs" >&2
}

if ! elsewhere DATABASE_URL; then
  $compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot --single-transaction --quick \
    --hex-blob --no-tablespaces --set-gtid-purged=OFF "$MYSQL_DATABASE"' | gzip > "$new/platform.sql.gz"
  # A pipe hides that its first part failed; the last line says that it did not.
  gzip -dc "$new/platform.sql.gz" | tail -n 1 | grep -q '^-- Dump completed'
fi

if ! elsewhere TIMESCALE_URL; then
  # It warns about circular foreign keys in tables of the extension: restore.sh
  # takes care of them.
  $compose exec -T timescale sh -c 'exec pg_dump -U postgres -Fc "$POSTGRES_DB"' > "$new/telemetry.dump" 2> "$new/telemetry.log" \
    || { cat "$new/telemetry.log" >&2; exit 1; }
  $compose exec -T timescale pg_restore --list < "$new/telemetry.dump" > /dev/null
  rm "$new/telemetry.log"
fi

$compose exec -T emqx1 sh -c 'd=$(mktemp -d) && emqx ctl data export --dir "$d" > /dev/null && cat "$d"/*.tar.gz && rm -r "$d"' > "$new/broker.tar.gz"
tar tzf "$new/broker.tar.gz" > /dev/null

tar czf "$new/settings.tar.gz" .env deploy/certs

mv "$new" "$root/$name"
trap - EXIT
find "$root" -mindepth 1 -maxdepth 1 -type d -name '20*Z*' -mtime "+$keep" -exec rm -r {} +
echo "$root/$name"
du -h "$root/$name"/*
