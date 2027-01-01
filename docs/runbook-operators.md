# Operator incident runbooks (D9)

First-response procedures for the VoltTrade Cloud platform. Backup/restore
detail lives in `docs/runbook-backup-dr.md`; TLS in `docs/tls.md`.

General triage order: **Alarms page** (platform watchdog alarms are
critical) → `/metrics` → app/broker logs.

---

## 1. MQTT broker down

**Symptoms:** critical alarm "Platform: it receives nothing from the devices,
because …" (no connection, the subscription refused, or the client not running);
no new telemetry from MQTT devices (direct-TCP polled devices keep working).
Devices are not reported as silent one by one: while the platform cannot hear
them, their silence means nothing.

**Actions:**
1. Check the embedded broker process/log (`npx tsx scripts/broker.ts`) —
   crash-loop usually means a TLS cert problem (`MQTT_TLS_KEY`/`MQTT_TLS_CERT`
   unreadable/expired) or port 1883/8883 already bound.
2. If `MQTT_URL` points at an external broker, check that broker's health
   and the platform client's auth (`MQTT_USERNAME`/`MQTT_PASSWORD`).
3. Restart the broker, then confirm the watchdog alarm auto-resolves
   (within ~1 min — the watchdog ticks every 60 s).
4. Gateways reconnect and send what they kept, if they can. Otherwise nothing is
   known of that time: reports spread what the counters show over it and mark it
   as estimated.

**Escalate if:** broker won't stay up > 10 min, or TLS handshake failures
persist after cert renewal.

## 2. Poller stall (watchdog alarm fires)

**Symptoms:** critical alarm "Platform: none of the N directly connected devices
has answered in the last 5 minutes"; direct-TCP devices stale in the UI.

**Actions:**
1. `GET /metrics` — check the poller/telemetry counters
   (`enertrek_telemetry_rows_*`) and per-device stats.
2. Narrow the blast radius: ALL devices stale → network egress, DB write
   path, or poller supervisor dead (restart app). ONE device stale → that
   device/network: it may have dropped the socket (e.g. ESMU drops idle
   sockets at 30 s — keep `pollIntervalSec` < 30) or changed IP.
3. Use Devices → **Test connection** against an affected device to get the
   exact transport error (timeout vs refused vs illegal-address).
4. Poll failures back off exponentially by design (`api/poller/backoff.ts`);
   a device that recovers resumes on its own — no restart needed.
5. Watchdog auto-resolves once a poll succeeds.

## 3. Measurements cannot be stored

**Symptoms:** critical alarm "Platform: measurements cannot be stored …";
`enertrek_telemetry_stuck_seconds` above 0 and `enertrek_telemetry_wal_bytes`
growing in `/metrics`; API errors if it is the MySQL database that is away.

**What happens meanwhile:** nothing is lost. Measurements are in files of the
replica that received them (`TELEMETRY_WAL_DIR`, by default `data/wal`), up to
`TELEMETRY_WAL_MAX_MB` (1 GB, some ten million samples). Above that the oldest are
given up, and `enertrek_telemetry_rows_dropped_total` counts them.

**Actions:**
1. Is the database up, and is there room on its disk? `docker compose -f
   docker-compose.prod.yml ps`, then the log of `timescale` or `mysql`. The log of
   the application has the reason after `[telemetry]`.
2. Put it right. Within 15 s the newest measurements are written, then the ones
   that waited. The files go away and the alarm closes by itself.
3. Was the application restarted in between? Then it takes over the files it finds.

**Do not** delete the files to "clear the backlog": they are the backlog.

**A few measurements are refused** (`enertrek_telemetry_rows_failed_total`):
the database takes the others, but not these. They are in `refused.jsonl` next to
the other files, each with the reason.

## 4. Alarm flood

**Symptoms:** hundreds of alarms in minutes, long messages with many alarms in
each, people called again because nobody acknowledged.

**Actions:**
1. Silence it first: Settings → Notifications → *Silenced alarms* (one rule,
   device or site, with a reason) or *Planned work*. The alarms are still raised
   and stay on record, and what is left when the silence ends is told then.
2. Find what they have in common (Alarms → Active). Usual causes: a limit that
   does not fit a device that was just added (kW and W mixed up), a gateway with a
   bad connection, or something real at the site.
3. Put it right: the limit or the duration of the rule (Alarms → Rules → edit),
   a rule of its own for the one device, or the register map of the profile. An
   alarm closes by itself when its condition is over; switching off or deleting a
   rule closes all of its alarms.
4. An open alarm is never raised a second time (`alarms.active_dedup_key`), so
   many alarms mean many devices or many breaches, not a fault of the platform.
   Values that go in and out of a limit need a longer duration.

**Nobody is told, although there are alarms:** look at *Messages sent* under
Settings → Notifications for the reason, use *Send a test* on the channel, and
see `enertrek_outbox_waiting` / `enertrek_outbox_failed_last_day` in `/metrics`.

## 5. The application was killed

**What happens automatically:** measurements that were not in the database yet are
in the files of that replica, and are written when it starts again. At most one
batch of them is stored twice, which changes neither energies nor averages much.
Leases run out after 90 s (two minutes for the energy controller), so the other
replica goes on with polling and with control, from what each device was last told.

**Actions:** none, normally. Look whether `data/wal` is empty again after a
minute. A line that was cut off in the middle is skipped.

If it is killed again and again, look at its memory (`docker stats`) and at the
last lines of its log.

## 6. Bringing back a backup

`docs/runbook-backup-dr.md`: what a backup holds, how to put it back on this
machine or on a new one, and how to try it.

---

## Quick reference

| Signal | Where |
|---|---|
| The platform's own alarms ("Platform: …") | Alarms page, `/readyz` (`status`, `broker`, `loopsDown`) |
| Messages and events that wait or were given up | `enertrek_outbox_waiting`, `enertrek_outbox_failed_last_day` (`queue="alarm-messages"`, `"webhooks"`) in `/metrics` |
| Prometheus metrics | `GET /metrics` (unauthenticated by design — restrict at proxy) |
| Access/error log with request ids | app stdout (`x-request-id` header per call) |
| Measurements that are not in the database yet | `data/wal` of each replica (`pending.jsonl`, `f-*.jsonl`) |
| Backup and restore | `deploy/backup.sh`, `deploy/restore.sh` |
| Control audit trail | `commands` table (every attempt, success and failure) |
