# System architecture (D9)

VoltTrade Cloud — single-node app (Hono + tRPC on Node, React/Vite UI) with
an embedded MQTT broker, a Modbus TCP poller, and MySQL/TiDB (or
TimescaleDB) storage. Everything below names the code that implements it.

```mermaid
flowchart LR
    subgraph Field
        G30[G30 gateway<br/>MQTT JSON]
        C30[C30 gateway<br/>transparent Modbus RTU]
        DEV[Direct devices<br/>inverters / BESS / meters]
        BUS[(RS-485 bus)]
        C30 --- BUS
    end

    subgraph Platform["VoltTrade Cloud (single node)"]
        BRK[Embedded MQTT broker<br/>aedes :1883 / mqtts :8883<br/>scripts/broker.ts]
        MQT[MQTT ingest<br/>api/mqtt/* — auto-provision,<br/>G30 JSON + C30 RTU decode]
        POL[Modbus TCP poller<br/>api/poller/* — per-device loop,<br/>read blocks, backoff]
        DEC[Modbus codec<br/>api/modbus.ts + RegisterDef maps<br/>contracts/modbus.ts]
        WAL[Batch writer<br/>files while the database is away<br/>api/telemetry/writer.ts]
        DB[(MySQL / TiDB: metadata, alarms, people, audit<br/>TimescaleDB or MySQL:<br/>samples 90 d, quarter-hours for good)]
        EMS[EMS controller<br/>schedules / peak shaving<br/>api/ems/controller.ts]
        API[HTTP :3000<br/>tRPC /api/trpc + REST /api/v1<br/>api/boot.ts]
        WD[Watchdog + /metrics<br/>api/lib/observability.ts]
        UI[React UI<br/>src/pages/*]
    end

    G30 -- "mqtts {prefix}/{uid}" --> BRK
    C30 -- "d2g/{uid} raw frames" --> BRK
    BRK --> MQT
    MQT --> DEC
    POL -- "FC3/FC4 reads :502" --> DEV
    POL --> DEC
    DEC --> WAL
    WAL --> DB
    DB --> API
    API --> UI
    WD -. raises platform alarms .-> DB
    API -- "control: FC6 + read-back" --> DEV
    API -- "control: g2d/{uid} downlink" --> BRK
    EMS -- setpoints via control path --> API
```

## Ingest paths

- **G30 (MQTT JSON):** gateways publish parsed JSON to `{prefix}/{uid}`;
  unknown gateways are auto-provisioned (disable with
  `MQTT_AUTO_PROVISION=0`). Decoded samples go to `persistTelemetry`.
- **C30 (transparent RTU):** raw Modbus RTU frames ride `d2g/{uid}` up and
  `g2d/{uid}` down. The ingest loop issues reads per the device's register
  map and decodes with the shared codec (`api/modbus.ts`).
- **Modbus TCP poller (`api/poller/service.ts`):** for direct-Ethernet
  devices — one TCP client per host:port, unit-id addressing per device,
  registers grouped into read blocks (same FC, gap ≤ 8, ≤ 120 words),
  per-device poll interval with exponential backoff on transport errors.
- **Register maps** are device profiles (`device_profiles` table; seeded by
  `scripts/seed-profiles.ts` + `scripts/seed-sunspec.ts`), editable in the
  UI. Keys are canonical metric names (`activePowerKw`, `socPercent`, …).

All paths converge on `persistTelemetry` → liveness tracking, alarm-rule
evaluation per sample, and the WAL batch writer.

## Storage

- **Writing** (`api/telemetry/writer.ts`): samples go to a file of this replica and
  are written in batches. While the database is away they wait in files, up to
  `TELEMETRY_WAL_MAX_MB`; the next process takes over what it finds. Delivery is
  at-least-once: after a crash the last batch may be there twice, which changes no
  energy. An alarm of the platform says when nothing can be written.
- **Two stores, one behaviour** (`api/telemetry/store.ts`): TimescaleDB
  (`TIMESCALE_URL`, the production stack) or MySQL/TiDB. `tests/measurements.test.ts`
  runs the same factory through both.
- **Samples and quarter-hours**: a minute's work of `api/telemetry/upkeep.ts`
  summarises every finished quarter of an hour (averages, lowest, highest, what the
  counters showed first and last) for good, and then deletes samples older than
  `TELEMETRY_RAW_DAYS` (default 90, an organization can have its own number).
- **One calculation of energy** (`api/telemetry/energy.ts`, `measured.ts`) for the
  dashboard, the reports and REST: differences of counters, restarts and readings that
  cannot be true taken care of, gaps spread and marked as estimated.
- **Newest values** have a table of their own: pages and control do not search the
  history for them, and every value has its own time.

## APIs & UI

- **tRPC** (`/api/trpc/*`) — the UI's API; optional `API_TOKEN` bearer
  guard. RBAC roles admin/operator/viewer (`api/middleware.ts`).
- **REST v1** (`/api/v1/*`) — read-only external API, Bearer API keys
  (`docs/api-v1.md`).
- **React UI** (`src/pages/*`) — Dashboard, Gateways, Devices (register-map
  viewer, test-connection), Alarms + rules, Reports, Settings
  (users, API keys, notification channels, EMS schedules).

## Control path

`api/control/execute.ts` — setpoints are whitelisted per model
(`device_profiles.controllable`), range-clamped, RBAC-gated
(operator/admin) and audited (every attempt, success and failure, lands in
`commands` with userId). Direct-TCP devices: FC6 write **+ read-back
verification** on a throwaway connection. C30 bus devices: FC6 frame via
the `g2d/{uid}` downlink (asynchronous, status "sent", no read-back). G30:
no downlink — control rejected. The EMS controller
(`api/ems/controller.ts`, BESS schedules/peak shaving) issues setpoints
through this same path. Future protocols plug into
`api/protocols/adapter.ts` (see `docs/protocols.md`).

## Observability & resilience

- **`GET /metrics`** — Prometheus counters/gauges: HTTP requests,
  telemetry rows written/failed, poller stats, MQTT status
  (`api/lib/observability.ts`).
- **Platform watchdog** — ticks every 60 s (after a 2 min startup grace):
  raises critical alarms when no replica receives anything from the broker,
  when none of the directly connected devices has answered for 5 minutes, or
  when background work did not start, and closes them on recovery. They take
  the same way to people as every other alarm: `docs/alarms.md`.
- **Audit** — tRPC mutations logged; control attempts in `commands`;
  request ids (`x-request-id`) on every API call.
- **Backup/DR** — `deploy/backup.sh` and `deploy/restore.sh`: both databases, the
  gateways' broker accounts and the settings; see `docs/runbook-backup-dr.md`.
- **TLS** — mqtts for gateways, HTTPS via reverse proxy for the app;
  `docs/tls.md`.

## Operational docs

`docs/commissioning.md` (site onboarding) · `docs/alarms.md` (alarms and
messages) · `docs/runbook-operators.md`
(incidents) · `docs/sla.md` (service levels) · `docs/protocols.md`
(protocol roadmap: IEC 61850, DNP3, OCPP, M-Bus).
