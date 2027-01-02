# VoltTrade Cloud

IoT energy-gateway monitoring and BESS/EMS control platform. It ingests
telemetry from energy meters, PV inverters and battery systems, raises and
escalates alarms, generates scheduled reports, and drives battery setpoints
under an explicit chain of control-safety interlocks.

## Architecture at a glance

- **Frontend** — Vite + React 19, tRPC client, Tailwind, i18n (English +
  Macedonian).
- **API** — Hono + tRPC 11, role-based access control (admin / operator /
  viewer / superadmin), cookie sessions with optional TOTP multi-factor, and
  API keys with scopes for the public REST surface under `/api/v1`.
- **Storage** — Drizzle ORM over MySQL/TiDB, with an optional TimescaleDB
  telemetry store. Ingest goes through a write-ahead log before the batch
  writer, so a crash does not lose the in-flight batch.
- **Ingest paths** — three, all converging on the same persist path:
  G30 JSON over MQTT, C30 transparent Modbus RTU over MQTT (with
  outstanding-read correlation), and direct Modbus TCP polling.
- **Control** — writes are gated by a per-profile whitelist, a
  draft/bench-verified/field-verified state, range clamping, and a read-back
  check. The EMS controller layers peak shaving over plans over schedules,
  with a fail-closed state-of-charge guard.

Deeper documents live in `docs/`: `architecture.md`, `protocols.md`, `alarms.md`,
`events.md`, `ha.md`, `commissioning.md`, `profiles.md`, `profiles-bess.md`,
`runbook-backup-dr.md`. A
severity-ordered review of known gaps is in `ARCHITECTURE_REVIEW.md`.

## Requirements

- Node.js 22
- MySQL 8 or TiDB (the `DATABASE_URL` target)
- An MQTT broker (EMQX in production; `npm run broker` starts a local aedes
  broker for development)

## Quick start (development)

```bash
npm ci
cp .env.example .env          # then fill in DATABASE_URL at minimum
npm run db:setup              # schema, device profiles, first administrator
npm run broker &              # local MQTT broker
npm run simulator &           # synthetic device traffic (optional)
npm run dev                   # http://localhost:3000
```

`db:setup` prints the administrator's generated password once, unless
`ADMIN_PASSWORD` is set.

## Production

```bash
sh deploy/init.sh             # .env with random secrets, self-signed certificate
# edit .env: PUBLIC_URL, ADMIN_EMAIL, mail; put the real certificate in deploy/certs
docker compose -f docker-compose.prod.yml up -d --build
```

That starts nginx (443 for people, 8883 for gateways), two application
replicas, a two-node EMQX cluster, TimescaleDB and MySQL, in the right order.
`docs/ha.md` describes updates, failover and monitoring; `docs/commissioning.md`
how to connect the first gateway.

## Try it without a database

The root `Dockerfile` builds an all-in-one demo image that boots an embedded
MariaDB, an MQTT broker, device simulators and sample data:

```bash
docker build -t volttrade-demo .
docker run -p 3000:3000 volttrade-demo     # admin@enertrek.local / admin1234
```

It is not a production artifact.

## Database setup

One command, for every state a database can be in:

```bash
npm run db:setup -- --dry-run   # say what would change
npm run db:setup                # do it
```

- An empty database gets the full schema from `db/snapshot/schema.sql`.
- An existing one gets the files of `db/migrations` it does not have yet, each
  recorded with a checksum in `schema_migrations`. It refuses to continue when
  an applied file has been edited, or when the database holds somebody else's
  tables.
- With `TIMESCALE_URL` set, `db/timescale/*.sql` is applied the same way.
- Missing device profiles are added. Shared ones that nobody has changed or
  verified are brought up to date with the library, all others are left alone
  (`docs/profiles.md`).
- When there is no user at all, the first administrator is created.

It is safe to repeat and to start from several containers at once (it takes a
database lock). In production it is `node dist/db-setup.js`, the compose
service `migrate`. How to change the schema: `db/migrations/README.md`.

`npm run db:setup -- --promote-admin` turns the account `ADMIN_EMAIL` into a
platform administrator — for installations created before that role existed.

A MySQL server reached over a network without TLS now needs an explicit
choice, because the driver no longer sends a password that could be read on
the way: append `?ssl={"rejectUnauthorized":true}` to `DATABASE_URL`, or, on a
network you trust, `?allowPublicKeyRetrieval=true`.

## Environment variables

`.env.example` is the reference and documents every variable inline. The ones
that change behaviour most:

| Variable | Effect |
| --- | --- |
| `DATABASE_URL` | Required. MySQL/TiDB connection string. |
| `AUTH_REQUIRED=false` | Open demo mode: no access control. Refuses to boot when `NODE_ENV=production`. |
| `API_TOKEN` | Bearer guard on `/api/trpc/*`. |
| `CONTROL_TELEMETRY_MAX_AGE_MS` | Safety. Maximum age of a telemetry sample that may inform a control decision (default 120000). |
| `MFA_ENCRYPTION_KEY` | 32 bytes of hex. Encrypts TOTP secrets at rest. |
| `MFA_REQUIRED=true` | Everybody signs in with a second factor. An organization can also decide so for itself. |
| `PUBLIC_URL` | The address browsers use. Without it no invitation or forgotten-password mail is sent. |
| `TRUSTED_PROXY_HOPS` | Reverse proxies in front of the app (default 1). Too high, and a caller can choose the address the audit log and the sign-in limits see. |
| `MODBUS_TCP_DENY`, `MODBUS_TCP_ALLOW` | Where the server may look for devices that people register by network address. Never on itself or at a cloud's metadata service; the production stack also excludes the network it shares with its databases (`own`). A Modbus program on the same machine needs `MODBUS_TCP_ALLOW=127.0.0.0/8`. |
| `SENTRY_DSN` | Background-task failure alerts. Unset means nobody is alerted. |
| `WEBHOOK_ALLOW_PRIVATE` | Permits webhook channels to reach private addresses. Off by default. |

## Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Vite dev server with the API mounted |
| `npm run build` | Frontend bundle, `dist/boot.js` and `dist/db-setup.js` |
| `npm run db:setup` | Bring the databases up to date (see above) |
| `npm run db:snapshot` | Regenerate `db/snapshot/schema.sql` after a schema change |
| `npm start` | Run the built server |
| `npm run check` | TypeScript project build (`tsc -b`) |
| `npm run lint` | ESLint |
| `npm test` | Vitest unit tests |
| `npm run test:coverage` | Vitest with coverage thresholds |
| `npm run test:e2e` | Playwright end-to-end tests |
| `npm run broker` / `npm run simulator` | Local MQTT broker and device simulator |

Continuous integration (`docs/ci.md`) runs typecheck, lint, unit tests with
coverage thresholds, every suite against a real MySQL and a real TimescaleDB, the
build, the production image, and an npm audit gate that hard-fails on any high or
critical advisory.

## Operational notes

- **Schema changes:** see `db/migrations/README.md`.
- **Tests:** `npm test`. Most of `tests/` needs real databases and is skipped
  without them: see "Tests against real databases" in `docs/ci.md`.
- **Backup:** `deploy/backup.sh` and `deploy/restore.sh`, see
  `docs/runbook-backup-dr.md`.
- **Destructive scripts** (`cleanup-*`, `clear-telemetry`)
  refuse to run against a non-local `DATABASE_URL` unless `ALLOW_UNSAFE_PROD=1`
  is set (v5 #22).
- **Optional hardening env:** `API_TOKEN` (Bearer guard on /api/trpc/*) +
  `VITE_API_TOKEN` (frontend — **DEPRECATED**, will be removed in v11; use
  session login instead), `MQTT_USERNAME`/`MQTT_PASSWORD` (broker auth),
  `MQTT_BIND_HOST`, `MQTT_AUTO_PROVISION=0` (disable zero-touch onboarding).
- **Second factor:** TOTP (RFC 6238) with 8 single-use backup codes, chosen by
  each person, or asked of everybody by the organization or by `MFA_REQUIRED`.
  TOTP secrets are AES-256-GCM encrypted at rest — set `MFA_ENCRYPTION_KEY`
  (64 hex chars / 32 bytes, e.g. `openssl rand -hex 32`). Fallback: a key is
  derived from `SESSION_SECRET`; with neither, nobody can turn it on.
- **Roles:** `viewer` looks, `operator` handles alarms and gives commands,
  `engineer` also sets up sites, devices, limits and schedules, `admin` also
  decides about people, keys and the record. They are per organization
  (`contracts/roles.ts`).
- **Days and time zones:** everything is stored in UTC. A day, in reports and on
  the dashboard, is the one at the site (`sites.timezone`), also when the clocks
  change; the intervals of the REST interface begin at midnight UTC.
- **Error reporting (audit wave 4):** set `SENTRY_DSN` to push background-task
  failures (EMS tick, poller loop, report scheduler, unhandled rejections) to
  Sentry. The reporter (`api/lib/error-reporting.ts`) speaks the Sentry HTTP
  store API directly — no SDK — with 60s fingerprint dedupe; uncaught
  exceptions are reported, then the process exits for the watchdog to restart.
  **Leaving `SENTRY_DSN` unset means nobody is alerted when a background task
  fails** — errors degrade to `console.error` in the process log only.
