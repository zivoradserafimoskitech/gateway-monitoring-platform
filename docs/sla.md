# Service Level Agreement — template (D9)

Template for an VoltTrade Cloud managed-monitoring offering. Bracketed
values are defaults to negotiate per contract. This document describes
service levels for the **platform**; field-device and last-mile network
availability are excluded (see §7).

## 1. Service description

Cloud energy monitoring: telemetry ingest (MQTT gateways + Modbus TCP
poller), storage, dashboards/reports, alarm rules with
notification/escalation, device control (setpoints/curtailment), REST v1
API, Prometheus metrics endpoint.

## 2. Availability target

| Tier | Monthly availability | Max monthly downtime |
|---|---|---|
| Standard | [99.5]% | ~3 h 39 m |
| Premium | [99.9]% | ~43 m |

- Measured as: HTTP 200 on the app health surface and successful telemetry
  ingest commits, sampled [1 min] intervals, excluding maintenance windows
  (§6) and exclusions (§7).
- The production stack (`docs/ha.md`) has two replicas of the application and two
  brokers, on one machine and with one database each. 99.9% needs more than one
  machine, and databases with a standby of their own.

## 3. Data durability: RPO / RTO

These tie directly to shipped features — do not promise better than the
deployed configuration:

| Layer | Mechanism | Contribution |
|---|---|---|
| Measurements that have arrived | Files next to the application until the database has them (`TELEMETRY_WAL_DIR`, at most `TELEMETRY_WAL_MAX_MB`) | Survive a crash of the application and an outage of the database |
| History | Samples for `TELEMETRY_RAW_DAYS` (default 90), quarter-hours for good | Energy and reports of years ago |
| Record | States of devices, alarms, commands and who did what for `RECORDS_KEEP_DAYS` (default 3 years) | What happened, and in which order |
| Backup | Every night `deploy/backup.sh` (both databases, gateway accounts, settings), copied to another machine | **RPO = [24 h]** (= how often it runs; more often for a stricter RPO) |
| Restore | `deploy/restore.sh`, on the same machine or a new one | **RTO = [4 h]** (22 s for a small installation with everything at hand; a new machine, and the size of the history, take the time) |

- Contractual **RPO: [24 h]**, **RTO: [4 h]** for the Standard tier.
  Premium: RPO [1 h] with a backup every hour, RTO [1 h] with warm standby.
- Executed for real: `docs/DRILL-EVIDENCE.md` (backup and restore), `docs/ha.md`
  (a replica killed, both replaced one after the other). Checked with every change
  of the code: `tests/batch-writer.test.ts`.

## 4. Support tiers & response times

| Severity | Definition | First response | Workaround/target fix |
|---|---|---|---|
| S1 — platform down / data loss | ingest stopped fleet-wide, DB unreachable, watchdog critical alarms | [1 h] (24×7 Premium / business hours Standard) | workaround [4 h], fix [24 h] |
| S2 — degraded | one ingest path down (broker or poller), alarm notification broken, API down but UI up | [4 business h] | fix [3 business days] |
| S3 — single site/device | one gateway offline, one device mis-decoding, profile correction | [1 business day] | next release / profile update |
| S4 — how-to / change request | commissioning help, new profile request, SLA/report questions | [2 business days] | scheduled |

Channels: [support email / portal]. S1 requires phone/pager escalation for
Premium.

## 5. Performance targets

- Telemetry ingest → visible in UI: ≤ [2 × device report interval] (MQTT)
  or ≤ [2 × pollIntervalSec] (polled devices).
- API p95 response: ≤ [500 ms] for `/api/v1/*` read endpoints at contracted
  fleet size.
- Alarm breach → notification dispatch: ≤ [1 min] (evaluation is per-sample;
  escalation loop ticks [configurable]).

## 6. Maintenance windows

- Scheduled maintenance: [Tue/Thu 02:00–04:00 local], announced ≥ [48 h]
  in advance by email. Emergency security patches may be applied with
  [4 h] notice.
- The replicas are replaced one after the other, so that an update loses no
  measurement (`docs/ha.md`, "Updating"). If the database is down for
  maintenance, measurements wait in files and are written afterwards.

## 7. Exclusions

- Field equipment: gateways, meters, inverters, RS-485 wiring, SIM/cellular
  or site internet — monitored **by** the service, not warranted by it.
- Customer-modified device profiles/register maps (editable by design).
- Force majeure, customer-caused outages, third-party broker/DB provider
  failures beyond contracted redundancy.
- Gaps caused by gateway-side outages: the platform cannot backfill data a
  gateway never sent (gateways with local buffering resume on reconnect).

## 8. Reporting & review

Monthly SLA report: availability %, S1/S2 incidents with timeline (from
audit log + watchdog alarm history), backups made and the last one that was
restored as a trial, capacity/telemetry volume trend. Quarterly review to
re-baseline tiers against actual `/metrics` history.
