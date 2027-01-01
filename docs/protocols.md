# How devices reach the platform

| What | How | Code |
|---|---|---|
| A gateway that reads its devices itself (G30 and others) | JSON over MQTT, topic `{prefix}/{uid}` | `api/mqtt/uplink.ts`, `api/ingest/json.ts` |
| A transparent gateway (C30) | Modbus RTU frames over MQTT, `d2g/{uid}` up and `g2d/{uid}` down | `api/mqtt/c30-bus.ts`, `c30-frames.ts`, `c30-loop.ts` |
| A device on the network | Modbus TCP, read by the platform | `api/poller/service.ts` |

All of them end in `api/ingest/take-in.ts`: the sample is kept, the device counts as
seen, and the alarm rules look at it.

## The JSON format

Whoever can choose what a gateway sends should send this, to
`{prefix}/{uid}` (the prefix is set on the gateway's page, `matis/gateway/pVariable`
unless it was changed):

```json
{
  "v": 1,
  "ts": "2026-11-03T10:00:05Z",
  "devices": [
    { "address": 1, "model": "PEM3000", "values": { "activePowerKw": 12.5, "energyImportKwh": 48211.7 } },
    { "address": 2, "ts": 1793700001, "values": { "batteryPowerKw": -30, "socPercent": 80 } }
  ]
}
```

- **`v: 1`** says that the values are as the platform has them: in the unit at the end
  of their name (kW, kWh, V, A, Hz, %), and battery power positive when the battery
  discharges. Nothing is converted.
- **`address`** is the Modbus address behind the gateway, 1–247. A device that is not
  known yet is added with the profile called `model`; the organization's own profile
  with that name comes before the shared one.
- **`ts`** is when it was measured: for the whole message, for one device, or for one
  sample. Seconds or milliseconds since 1970, or `2026-11-03T10:00:05Z`; without a zone
  it is taken for UTC.
- **`values`** may be a list of samples, each with its own `ts` and `values`. This is how
  a gateway sends what it kept while it had no connection:
  `"values": [{ "ts": 1793700001, "values": { … } }, { "ts": 1793700061, "values": { … } }]`.
- What a device cannot say is left out, or `null`. It is not `0`.

### What else is understood

Gateways whose format cannot be chosen: `{ "addr": 3, "data": { … } }`, lists of that,
and `{ "1": { … }, "2": { … } }` by address; also with `slave` or `id`, and with the
values beside the address. What a meter measures is found by any of its usual names
(`P`, `Psum`, `U1`, `Ua`, `EPI` …, see `NAMES` in `api/ingest/json.ts`), everything else
by its name in the profile.

Units come from the profile: with `W`, `Wh`, `var` or `VA` there, the value is divided by
1000. With nothing in the profile it is taken for kW. How large a number is says nothing
about its unit, so nothing is guessed from that.

## When it was measured

By the time in the message, corrected by what the clock of the gateway is wrong. That
error is what several messages in a row have in common: at least three within five
minutes that are equally late. What has waited in a gateway gets less and less late while
it catches up, and is not taken for a wrong clock. Until the clock is known, when it
shows the same time all along, or without any time, a message counts from when it
arrives. The gateway's page says which of these it is, and by how much the clock is off.

Nothing is dated into the future, or further back than 31 days. A sample that is older
than two minutes belongs to the history: no alarm is raised or closed because of it.

C30 and Modbus TCP have no time of their own: there it is the moment of the answer.

## What is not a value

Devices have ways of saying that they have none, and the number behind it must not be
stored: an inverter would produce −2,147,483 kW every night. Of each metric the platform
therefore knows either its last value or why there is none:

| Reason | When |
|---|---|
| `none` | The registers hold the pattern for "no value" (`0xFFFF`, `0x8000`, `0xFFFFFFFF`, `0x80000000`, NaN), or the JSON has nothing under the name |
| `range` | The value is outside the limits in the profile |
| `refused` | The device does not know the register (Modbus exception) |

It is on the device's page, in `GET /api/v1/devices/:id/latest` under `rejected`, and
counted in `enertrek_telemetry_values_rejected_total`.

A message that cannot be used at all is counted in
`enertrek_messages_unusable_total{reason}` and, when it matters, shown on the gateway's
page: it is no JSON, it has no values, it is damaged, or it fits no block of registers of
the device it is from (or more than one).

## Transparent gateways

The answer to a Modbus read does not say which registers it holds. It is attributed

1. to the request it answers. There is one request at a time on each bus, and nothing is
   asked that a late answer could be mistaken for (`c30-bus.ts`);
2. when nobody has asked, because the module reads its bus by itself, to the one block of
   the device's registers that has its length;
3. otherwise to nothing.

A module that reports by itself is not polled. `C30_POLL=0` switches polling off
altogether.

## Modbus TCP

Each device has its own rhythm, from one second up. Registers of the same function that
are close to each other are read together. There is one connection for each address and
port, which setpoints use too, ahead of the polls. A device that does not answer is asked
less and less often, up to every five minutes.

## When the database is away

| | |
|---|---|
| JSON, and modules that report by themselves | Goes on: gateways, devices and profiles are in memory, samples wait in files (`TELEMETRY_WAL_MAX_MB`) |
| Modbus TCP | Goes on: the replica that polled before goes on polling |
| C30 that is polled | Nothing is asked, as the requests are in the database. The counters of energy bridge the gap |
| A gateway or device that was never seen before | Is added when it reports after that; what it sent before is lost |
| Alarms | Are raised afterwards, for as long as the condition has lasted |

With a database that hangs instead of refusing it is the same.

## Adding a protocol

- Devices are rows of `meters`, behind a row of `gateways`. What can be read and written
  is in the profile of their model.
- Whatever reads them calls `takeIn(device, decoded, at)`, or `keep` and `judge` when it
  must not wait for the alarm rules. `decoded` has the values by their names in
  `contracts/metric-names.ts`, in the units and signs of the platform, and what could not
  be read with the reason.
- Devices and profiles come from `fleet()` (`api/ingest/fleet.ts`), not from the database.
- One replica does it: `leaseHeld` in `api/lib/leader.ts`.
- Setpoints go through `api/control/execute.ts`, which knows the limits, the emergency
  stop, the read-back and the record of commands.

## Per-protocol assessments

> Honest scope note: each of these is a **separate integration project**, not
> a config change. Estimates assume a senior engineer with protocol experience
> and test hardware, and cover adapter + profiles + e2e probe, not vendor
> certification.

### IEC 61850 (utility substation)

- **Shape:** client (ICD/SCD-configured MMS over TCP :102) polling logical
  nodes (MMXU, MMTN, ZBAT...) and mapping data attributes to canonical keys.
  GOOSE/SV are out of scope for monitoring.
- **Plug-in:** new poll loop (like `api/poller/service.ts`), one MMS
  association per IED; decode → `takeIn`. Control via controllable
  whitelist → MMS write/operate (with select-before-operate where required).
- **RegisterDef fit:** poor (object models, not registers) — needs a small
  per-profile point list; store as JSON in the profile `notes`/`registerMap`
  extension or a new column.
- **Effort:** 6–10 weeks (library e.g. libiec61850 bindings or a TS MMS
  stack; SCD parsing; per-IED type testing).
- **Security:** no encryption in baseline MMS — segment the substation VLAN,
  jump-host the platform, or require IEC 62351 TLS where the IEDs support it.
  Role-based access at the IED; treat control as privileged and audited.

### DNP3 (utility SCADA)

- **Shape:** outstation is the field device; platform acts as DNP3 master
  (TCP :20000). Poll analog/binary inputs (classes 1/2/3 or integrity),
  map to metric keys; control via CROB/analog output operates.
- **Plug-in:** master poll loop feeding `takeIn`; control through
  the whitelist with direct-operate (and read-back via class-0 poll).
- **Effort:** 4–8 weeks (mature master libraries exist in C++/Java; TS
  options are thin — budget for bindings).
- **Security:** DNP3 Secure Authentication v5 (challenge-response) where
  supported; TLS wrapper per IEC 62351-3; otherwise isolate the SCADA link.
  Never bridge DNP3 onto the office LAN unauthenticated.

### OCPP 1.6J / 2.0.1 (EV chargers)

- **Shape:** platform runs an OCPP **Central System** (WebSocket :9000);
  chargers dial in. MeterValues/StatusNotification → telemetry;
  RemoteStart/Stop, SetChargingProfile → control.
- **Plug-in:** new WS server started in `api/boot.ts` (alongside the MQTT
  broker); charger = device row (model `ocpp-charger-*`); decoded samples →
  `takeIn`. Transaction state (start/stop, idTag) maps naturally
  onto the existing commands/audit pattern.
- **Effort:** 4–6 weeks for 1.6J core profile (mature TS/JS libraries
  exist); +2–4 weeks for smart-charging profiles or 2.0.1.
- **Security:** per-charger Basic auth over wss:// (TLS mandatory in
  production); certificate-based mutual TLS for 2.0.1 security profiles;
  rate-limit connection attempts — chargers retry aggressively.

### M-Bus (EN 13757, heat/water/gas meters)

- **Shape:** wired M-Bus needs a level converter/master; **wireless M-Bus**
  (868 MHz) needs an RF gateway that typically forwards decoded telegrams
  over MQTT or TCP — the cleanest integration is a gateway that already
  speaks our MQTT ingest format.
- **Plug-in:** decode VIF/DIF records → canonical keys (energy, volume,
  flow, temperature); one device row per meter (secondary addressing by
  meter ID).
- **Effort:** 2–4 weeks with a gateway doing RF + telegram decode (platform
  side is just a new payload decoder); 6+ weeks for a native wired master.
- **Security:** wireless M-Bus telegram encryption (AES-128 per OMS) must be
  terminated at the gateway or in the decoder — keys are per-meter secrets,
  store them like API keys (hashed/encrypted at rest).

`scripts/seed-sunspec.ts` has the SunSpec profiles (`--dry-run` checks them without a
database), and says which base address they assume.
