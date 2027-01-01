# High availability (v8/D6)

Two stateless-ish app replicas behind nginx, a 2-node EMQX cluster for the
gateway fleet, TiDB (or managed MySQL) for metadata, TimescaleDB for
telemetry. The app connects to the broker as a **client** via `MQTT_URL`;
when unset it uses the local dev broker (`scripts/broker.ts`) — there is no
embedded broker inside the app process.

## Architecture

```mermaid
flowchart LR
    P[People<br/>https :443]
    G[G30/C30 gateways<br/>mqtts :8883]
    N[nginx<br/>TLS, rate limits, balancing]
    subgraph Apps[App replicas]
        A1[app-1]
        A2[app-2]
    end
    subgraph Brokers[EMQX cluster]
        E1[emqx1]
        E2[emqx2]
        E1 <--> E2
    end
    subgraph Data
        T[(MySQL / TiDB)]
        TS[(TimescaleDB)]
        W1[(wal-1)]
        W2[(wal-2)]
    end
    P --> N
    G --> N
    N --> A1 & A2
    N --> E1 & E2
    E1 & E2 -->|shared subscription<br/>$share/enertrek/#| A1 & A2
    A1 & A2 --> T
    A1 & A2 --> TS
    A1 --- W1
    A2 --- W2
```

## Health endpoints

| Endpoint   | Meaning |
|------------|---------|
| `/healthz` | 200 — the process answers |
| `/readyz`  | 200 `ready`, 200 `degraded`, or 503 `not ready`; `components` says why |
| `/metrics` | Prometheus text; with `METRICS_TOKEN` set it needs `Authorization: Bearer …` |

A replica is **not ready** only when the metadata database does not answer:
then it cannot serve a single page. Without the broker, or with a background
loop that did not start, it is **degraded** and stays in the pool — taking both
replicas out because the broker is down would turn a missing feed into a
missing application.

nginx answers `/readyz` and `/metrics` with 404 from outside. Prometheus belongs
on the compose network and scrapes `app-1:3000` and `app-2:3000` separately.
Worth alerting on: `enertrek_mqtt_subscribed == 0` (connected, but the broker
refuses the subscription), `enertrek_db_up == 0`, `enertrek_loop_started == 0`,
`enertrek_telemetry_stuck_seconds > 120` (measurements cannot be stored).

The platform also raises its own alarm (`Platform watchdog: …`). Every replica
reports once a minute what it sees (`replica_heartbeats`); the alarm is active
while **no** replica receives telemetry, so one replica losing its connection
does not page anybody.

## Updating without downtime

Schema changes are additive, so the running version keeps working against the
new schema. Prepare the databases, then replace one replica at a time:

```bash
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml run --rm migrate
docker compose -f docker-compose.prod.yml up -d --no-deps --wait app-1
docker compose -f docker-compose.prod.yml up -d --no-deps --wait app-2
```

nginx looks the replicas' addresses up again every 10 seconds, so it needs no
reload.

## State audit — what lives where

| State | Location | Replica-safe? |
|---|---|---|
| Sessions (cookies) | `sessions` table in **DB** | yes — any replica serves any session |
| Session/user cache | DB + 60 s **RAM** cache per replica | yes — writes call `evictUserCache()`; worst case 60 s staleness on the other replica |
| Login lockout | `login_attempts` table + per-replica cache | yes — a lockout earned on one replica is enforced on the other |
| Pending MFA challenge | `mfa_pending` table | yes — any replica can complete a challenge another issued |
| Alarm rules: what is out of its limits, and since when | `alarm_breach_state` table + a copy of a few seconds per replica | yes — the table decides whenever something changes |
| API keys | DB, asked at every request | yes — a revoked key is refused at once everywhere |
| Measurements on their way into the database | files on the **local disk of each replica** (`TELEMETRY_WAL_DIR`) | per replica by design — **never share the volume**: each takes over the files it finds when it starts. Replicas write different samples, because the subscription is shared |
| Telemetry data | TimescaleDB | yes |
| OTA job state | `ota_jobs` in DB | yes (see below) |
| EMS schedules/config | DB | yes (see below) |
| Report schedules | DB | yes (see below) |
| Organization exports | `exports` volume, shared by the replicas | yes — each file is written once, by one replica |
| Reports | nowhere: made when they are asked for or sent | yes |
| Replica health | `replica_heartbeats` | yes — each replica writes its own rows |
| MQTT broker state | EMQX cluster | 2-node static cluster, shared cookie |

## Shared state (was per-process)

Three structures used to live in module-level Maps and behaved incorrectly with
more than one replica. All three now live in the database:

| Was | Table | Why it mattered |
| --- | --- | --- |
| Login lockout counters | `login_attempts` | Each replica counted independently, so the brute-force budget was five attempts **per replica** rather than five in total — the limit scaled with the fleet |
| Pending MFA challenges | `mfa_pending` | A challenge issued by one replica did not exist on the other, so a correct second factor was rejected whenever the load balancer moved the request |
| Alarm hysteresis | `alarm_breach_state` | MQTT ingestion is deliberately not leased, so both replicas evaluate the same rules. Separate state meant a breach could be raised twice or a clear missed |

Lockouts and alarm rules keep a short-lived copy per replica in front of the
table, so that ordinary traffic does not ask the database about every request
and sample. The table is the authority. While it cannot be reached a lockout
falls back to what the replica knows itself.

`alarm_breach_state.since` also records when a condition STARTED, which is what
"beyond the limit for N seconds" needs and what a restart used to throw away.

## Single-writer leases

Loops that command plant hold a lease in the `leader_leases` table before
acting (`api/lib/leader.ts`). Exactly one replica wins; the others skip the
tick. The lease is renewed every tick and expires after 90 s (two minutes for the
energy controller), by the clock of the database, so a replica that dies hands
over rather than blocking control indefinitely. One that is stopped (SIGTERM, as
in every deployment) gives its leases up at once, and the next one goes on from
what `ems_device_state` says each device was told.

The database is already a hard dependency, so this needs no Redis. It
generalises the conditional UPDATE the report scheduler was already using.

| Lease | Held by |
| --- | --- |
| `ems-controller` | the EMS tick (connection limit, peak shaving, plans, schedules, watchdog refresh) |
| `tariff-optimizer` | a new plan for each battery with a tariff, every 15 minutes |
| `battery-soh` | capacity estimates from finished discharges |
| `modbus-poller` | the direct-TCP poll loop |
| `c30-bus` | polling behind transparent gateways, and the answers' time limits |
| `ota-manager` | OTA dispatch and the ack-timeout sweep |
| `report-scheduler` | reports that are sent by schedule |
| `telemetry-upkeep` | quarter-hours made from the samples, and samples deleted when they are old enough |
| `data-export`, `org-deletion` | organisation exports and deletions; held for as long as one takes |

A failure to reach the database means **not** the leader. Failing closed is
correct: each of these loops reads its instructions from that same database, so
it has nothing useful to do while the database is unreachable.

`LEADER_LEASES=off` disables the mechanism entirely for single-instance
deployments, where the round trip per tick buys nothing.

Not leased, deliberately: **MQTT ingestion**, which is balanced across replicas
by the shared subscription and is supposed to run everywhere, and the messages
of alarms and webhooks, where every single one is claimed before it is sent.

## Duplicate-loop analysis (2 replicas)

All background loops run on **every** replica. Effects and guards:

| Loop | Duplicate effect | Guard |
|---|---|---|
| **MQTT ingestion** | Two clients subscribing `#` would both receive every uplink → double telemetry rows | **Shared subscription**: when `MQTT_URL` is set the app subscribes `$share/enertrek/#` — EMQX delivers each message to exactly one group member. (A broker that speaks only MQTT 3.1.1 — like aedes, the development broker — usually lacks `$share`, so the app subscribes plain `#` there and says so in the log: every replica then gets every message, i.e. run a single replica. `MQTT_SHARED_SUB=1` insists on sharing, `0` turns it off.) |
| **EMS controller** | Both replicas evaluate the same schedules and could write the same setpoint twice | **Leased** (`api/lib/leader.ts`, lease `ems-controller`): exactly one replica runs the tick. A replica that dies stops renewing and another takes over once the lease lapses, so control moves rather than stopping. Previously this relied on FC6 writes being value-idempotent, which made a duplicate merely cosmetic — but the in-RAM 5-minute dedup was per replica, so the guarantee was weaker than it looked. |
| **OTA manager** | Both replicas dispatch the same pending job → two publishes of the same jobId | **Leased** (`ota-manager`). The ack path was already tolerant — `handleOtaAck` only transitions jobs still in `sent` — but the timeout sweep could double-increment `attempts` and fail a job an attempt early. |
| **Report scheduler** | Both replicas find the same report due → **two mails** | **Leased** (`report-scheduler`). What has been reported is noted after the mail has gone out (`report_schedules.reported_until`): one that could not be sent is tried again every half hour, and after a crash in between a mail may come twice, never not at all. |
| **Quarter-hours and deleting old samples** | Both replicas do the same work | **Leased** (`telemetry-upkeep`). Every step can be repeated: a quarter-hour depends on nothing but its own samples, and samples are deleted only once they are summarised. |
| **Alarms and their messages, webhook events** | Both replicas notice the same condition, or work on the same queue | Not leased. An open alarm has a unique key; whoever tells about it does so in one transaction that only one replica can win; every message and event is claimed by a conditional update before it is sent. A claim that is not finished runs out after two minutes: after a crash a message may arrive twice, and none is lost. |
| **Modbus TCP poller** | Two replicas polling the same direct-TCP device → **double telemetry rows** | **Leased** (`modbus-poller`). A replica that does not hold the lease tears down its per-device timers and stands by. This used to be a manual limit requiring `POLLER_ENABLED=0` on the second replica; that variable still works as a hard override. |

## Failover drills

Executed 2026-08-13 (audit wave 3) — full evidence in
`docs/DRILL-EVIDENCE.md`:

- **Broker kill drill**: `pkill` on the embedded dev broker → watchdog
  restarted it in 20 s, `/readyz` back to 200 in ≤ 59 s, sims + app MQTT
  client reconnected, **0 telemetry rows lost**, ~60 duplicate rows from
  at-least-once redelivery (documented tolerance).
- **Backup → scratch restore drill** of the scripts of that time, which copied
  only a part of the tables.
- Organic same-day evidence: the watchdog recovered the whole stack after a
  full outage at 10:19Z; a second outage (11:08Z–12:21Z) showed the watchdog
  itself has no supervisor — run it under systemd/cron in real deployments.

Drills repeat quarterly, rotating the killed component.

Executed 2026-12-26 against `docker-compose.prod.yml` as shipped, with one
gateway publishing over TLS and a client using the API all the time:

| What happened | Telemetry | API |
|---|---|---|
| `emqx1` killed, later `app-1` killed (SIGKILL), 5 messages/s | 149 sent, 149 stored | 1 of 119 requests failed, in the seconds after the replica died |
| both replicas replaced one after the other, 10 messages/s | 338 sent, 338 stored | 0 of 552 failed |

Executed 2027-01-01, with everything on one machine: backup, loss of every
volume, restore from the folder alone in 22 s, and everything was the same. See
`docs/runbook-backup-dr.md`.

## Limits

- **One machine.** The compose stack survives the loss of a process or a
  container, not of the host. MySQL, TimescaleDB and nginx run once each. For
  more, point `DATABASE_URL` and `TIMESCALE_URL` at managed databases and run
  the rest on an orchestrator.
- **A replica that dies** (rather than being stopped) can fail the few requests
  that nginx had just sent to it. The web application repeats reads by itself.
- **Broker accounts** live in EMQX's own database. `deploy/backup.sh` copies them
  together with the other databases.
