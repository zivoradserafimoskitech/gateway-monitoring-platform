# Backup and restore

`deploy/backup.sh` copies everything that `docker-compose.prod.yml` consists of
into one folder, while the platform goes on working. `deploy/restore.sh` puts
such a folder back, on the same machine or on a new one.

| File | What is in it |
|---|---|
| `platform.sql.gz` | MySQL: organizations, people and their second factor, devices, register maps, settings, alarms, the record of actions — every table, from one moment |
| `telemetry.dump` | TimescaleDB: samples and quarter-hours |
| `broker.tar.gz` | EMQX: the account of every gateway. Without it no gateway could connect until its account is made again |
| `settings.tar.gz` | `.env` and `deploy/certs` |

`.env` holds `MFA_ENCRYPTION_KEY`. Without that very key nobody's second factor
and no secret of a sign-in provider can be read from the database, so the
databases alone are not enough. It also means that the folder holds every secret
of the platform: the script makes it readable for its owner only. Keep it that
way where you copy it to.

Not in it: organization exports (`exports` volume), which can be made again, and
measurements that are not in the database yet (`wal-1`, `wal-2`), which there
are only while the database is away.

## Every night

```cron
# /etc/cron.d/volttrade — at 02:15, kept for 14 days
15 2 * * * root cd /opt/volttrade && sh deploy/backup.sh /var/backups/volttrade 14 >> /var/log/volttrade-backup.log 2>&1
```

- **Copy the folder to another machine or an object store.** A backup on the
  disk of the database is lost together with it.
- **See that it is made.** The script ends with an error, and leaves a folder
  called `….unfinished`, when anything is missing: let cron mail its output, or
  watch the age of the newest folder.
- Samples make up most of it, and they are kept for `TELEMETRY_RAW_DAYS`. If the
  night is too short for a large fleet, use the continuous backup of a managed
  TimescaleDB, or [pgBackRest](https://pgbackrest.org), for that database.

### Databases outside the stack

Where `.env` sets `DATABASE_URL` or `TIMESCALE_URL`, that database runs somewhere
else. The script says so and leaves it out: use the backups of the provider, or
from any machine that reaches it

```bash
mysqldump -h HOST -u USER -p --single-transaction --quick --hex-blob \
  --no-tablespaces --set-gtid-purged=OFF DATABASE | gzip > platform.sql.gz
pg_dump "$TIMESCALE_URL" -Fc > telemetry.dump
```

The same `mysqldump` is the backup of an installation without the compose stack,
which keeps its measurements in MySQL too.

## Bringing it back

On the same machine:

```bash
sh deploy/restore.sh /var/backups/volttrade/2027-01-01T021500Z
```

It asks first, because **everything that is there now is replaced**. Then it stops
the application, fills both databases and the broker, and starts everything again.

On a new machine: Docker, the same version of this repository, and the folder.

```bash
tar xzf /path/to/2027-01-01T021500Z/settings.tar.gz     # in the repository: .env and deploy/certs
docker compose -f docker-compose.prod.yml build
sh deploy/restore.sh /path/to/2027-01-01T021500Z
```

Then point the DNS name to it. The gateways connect by themselves: same name,
same certificate, same accounts.

- A backup of an **earlier version** is brought to the current schema when the
  application starts. A later version cannot be put into an earlier one.
- People who signed in after the backup have to sign in again.
- What was measured between the backup and the loss is gone, unless the gateways
  keep it themselves and send it again. Measurements that were still waiting in
  `wal-1` and `wal-2` on the same machine are written when it starts.
- The EMS reads from the database what each device was last told, and goes on
  from there. Look at the batteries after a restore: a command given after the
  backup is not known to it.

## Trying it

A backup that was never restored is a hope. Once in three months, on another
machine: restore the newest folder as above with `PUBLIC_URL` changed in `.env`,
sign in, and compare the number of devices and the newest measurement with the
real installation. Do **not** let it reach the real devices: no route to their
addresses, and no gateway that points to it.

Executed on 2027-01-01 against the stack as shipped: backup taken, all volumes
deleted, restored from the folder alone. 48 tables with the same checksum, the
same samples and quarter-hours (MD5), and the gateway reported again with its own
account. See `docs/DRILL-EVIDENCE.md`.
