#!/bin/sh
# Puts a copy made by deploy/backup.sh in the place of EVERYTHING that is there.
#
#   sh deploy/restore.sh /var/backups/volttrade/2027-01-01T021500Z
#
# On a new machine: the same version of this repository, settings.tar.gz
# unpacked in its folder, then this. The schema is brought up to date by itself
# when the copy is from an earlier version.
# More: docs/runbook-backup-dr.md
set -eu
cd "$(dirname "$0")/.."

from=${1:?usage: sh deploy/restore.sh <folder of one backup> [--yes]}
compose=${COMPOSE:-docker compose -f docker-compose.prod.yml}
if [ ! -f .env ]; then
  echo "There is no .env. First: tar xzf $from/settings.tar.gz" >&2
  exit 1
fi
[ ! -f "$from/platform.sql.gz" ] || gzip -t "$from/platform.sql.gz"
tar tzf "$from/broker.tar.gz" > /dev/null

if [ "${2:-}" != --yes ]; then
  printf 'Everything in this installation is replaced by %s. Type "replace" to go on: ' "$from"
  read -r answer
  [ "$answer" = replace ] || exit 1
fi

$compose stop nginx app-1 app-2
$compose up -d --wait mysql timescale emqx1 emqx2

if [ -f "$from/platform.sql.gz" ]; then
  echo "MySQL ..."
  $compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot \
    -e "DROP DATABASE IF EXISTS \`$MYSQL_DATABASE\`; CREATE DATABASE \`$MYSQL_DATABASE\`"'
  gzip -dc "$from/platform.sql.gz" | $compose exec -T mysql sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot "$MYSQL_DATABASE"'
fi

if [ -f "$from/telemetry.dump" ]; then
  echo "TimescaleDB ..."
  $compose exec -T timescale sh -euc '
    sql() { db=$1; shift; psql -U postgres -qAt -v ON_ERROR_STOP=1 -d "$db" "$@" > /dev/null; }
    sql postgres -c "drop database if exists \"$POSTGRES_DB\" with (force)" -c "create database \"$POSTGRES_DB\""
    sql "$POSTGRES_DB" -c "create extension if not exists timescaledb" -c "select timescaledb_pre_restore()"
    pg_restore -U postgres -d "$POSTGRES_DB" --exit-on-error
    sql "$POSTGRES_DB" -c "select timescaledb_post_restore()" -c "analyze"' < "$from/telemetry.dump"
fi

echo "EMQX ..."
# It wants the file to be called like the folder inside it.
inside=$(tar tzf "$from/broker.tar.gz" | head -n 1 | cut -d/ -f1)
$compose exec -T emqx1 sh -euc 'd=$(mktemp -d); cat > "$d/$0.tar.gz"; emqx ctl data import "$d/$0.tar.gz"; rm -r "$d"' "$inside" < "$from/broker.tar.gz"

$compose up -d --wait
echo "done: sign in and see whether the devices report"
