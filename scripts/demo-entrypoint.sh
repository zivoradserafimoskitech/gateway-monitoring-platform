#!/bin/bash
# Entrypoint of the all-in-one demo image (./Dockerfile).
#
#   DATABASE_URL set → prepare that database and run the application, nothing else
#   not set          → DEMO: embedded MariaDB, MQTT broker, device simulators and
#                      sample data, then the application
#
# Every step can be repeated, so a restarted container keeps its data.
set -euo pipefail

log() { echo "[demo-entrypoint] $*"; }

if [ -n "${DATABASE_URL:-}" ]; then
  log "DATABASE_URL is set — no embedded database, sample data or simulators"
  node dist/db-setup.js
  exec node dist/boot.js
fi

# A fixed, published password belongs to a demo that is thrown away.
export ADMIN_EMAIL="${ADMIN_EMAIL:-admin@enertrek.local}"
export ADMIN_PASSWORD="${ADMIN_PASSWORD:-admin1234}"
export ORG_NAME="${ORG_NAME:-Demo organization}"

log "=================================================================="
log "DEMO MODE — embedded database, published password, no real devices"
log "  sign in: $ADMIN_EMAIL / $ADMIN_PASSWORD"
log "=================================================================="

cd /app
mkdir -p /app/logs

export DATABASE_URL="mysql://volttrade:volttrade@127.0.0.1:3306/volttrade"
export EMAIL_TRANSPORT="${EMAIL_TRANSPORT:-log}"
export EMS_TICK_S="${EMS_TICK_S:-15}"
export MODBUS_TCP_ALLOW="${MODBUS_TCP_ALLOW:-127.0.0.0/8}" # the simulated devices
export TZ="${TZ:-UTC}"

DATADIR=/var/lib/mysql

# 1) MariaDB: initialize the data dir only when empty (idempotent on restart).
if [ ! -d "$DATADIR/mysql" ]; then
  log "initializing MariaDB data dir $DATADIR"
  mariadb-install-db --user=mysql --datadir="$DATADIR" --skip-test-db >/dev/null
else
  log "existing MariaDB data dir — skipping init"
fi

mkdir -p /run/mysqld
chown mysql:mysql /run/mysqld "$DATADIR"

log "starting MariaDB (127.0.0.1:3306)"
mariadbd-safe --user=mysql --datadir="$DATADIR" \
  --bind-address=127.0.0.1 --port=3306 >>/app/logs/mariadb.log 2>&1 &

ready=0
for _ in $(seq 1 60); do
  if mariadb-admin ping >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [ "$ready" != "1" ]; then
  log "FATAL: MariaDB did not answer within 60s (see /app/logs/mariadb.log)"
  exit 1
fi
log "MariaDB is up"

# 2) Database + app user (idempotent). TCP connections from 127.0.0.1 can
#    match either 'localhost' or '127.0.0.1' depending on name resolution —
#    create both.
mariadb <<'SQL'
CREATE DATABASE IF NOT EXISTS volttrade;
CREATE USER IF NOT EXISTS 'volttrade'@'localhost' IDENTIFIED BY 'volttrade';
CREATE USER IF NOT EXISTS 'volttrade'@'127.0.0.1' IDENTIFIED BY 'volttrade';
GRANT ALL PRIVILEGES ON volttrade.* TO 'volttrade'@'localhost';
GRANT ALL PRIVILEGES ON volttrade.* TO 'volttrade'@'127.0.0.1';
FLUSH PRIVILEGES;
SQL

# 3) Schema, device profiles, administrator — the same command production uses.
node dist/db-setup.js

# 4) Sample data: PV plant (:5021), ESMU fleet (:5022) and the ESMU control
#    whitelist (bench_verified, like dev).
log "seeding demo data"
npx tsx scripts/provision-pv-demo.ts
npx tsx scripts/provision-esmu-demo.ts
npx tsx scripts/seed-esmu-control.ts

# 5) Broker and simulated devices.
log "starting MQTT broker + device simulators"
npx tsx scripts/broker.ts >>/app/logs/broker.log 2>&1 &
npx tsx scripts/device-simulator.ts --port 5021 --inverters 6 --bess 2 >>/app/logs/sim5021.log 2>&1 &
npx tsx scripts/device-simulator.ts --esmu --port 5022 --strings 2 >>/app/logs/sim5022.log 2>&1 &
npx tsx scripts/simulator.ts >>/app/logs/sim.log 2>&1 &

log "starting app on 0.0.0.0:3000"
exec node dist/boot.js
