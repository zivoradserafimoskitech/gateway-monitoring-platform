# Public REST API v1 (v7/C11)

JSON API for external integrations (dashboards, SCADA bridges, billing, fleet
tooling, optimizers). Everything can be read; plans for batteries and prices for
the built-in optimizer can also be written. Authentication: **Bearer API key**.
An administrator makes keys under Administration → Other systems. A key is shown
**exactly once** (only its sha256 and its first 12 characters are stored),
belongs to one organization and opens nothing outside it.

**What a key may do** is chosen when it is made. Every key can read; the two
others are extra:

| On the page | Scopes | Opens |
|---|---|---|
| Read | `read` | every GET route except the history of measurements |
| Also read the history of measurements | `telemetry:read` | `GET /api/v1/devices/:id/telemetry`, together with `read` |
| Also set battery plans and energy prices | `control`, `ems:write` | `PUT /api/v1/devices/:id/ems-plan` and `PUT /api/v1/tariffs/:id/prices`. Both decide what the batteries do |

A key for an ERP or an optimizer usually needs all of it. A key without the scope
a route asks for gets `403 { "error": "API key lacks required scope: <scope>" }`.
Keys from before there were scopes can read and nothing else.

A key can have an **end** (`401 { "error": "API key expired" }` afterwards), and
can be revoked: it is then refused at once.

Everything a key changes is on the audit log of its organization as
`API: <name of the key>`, the refused requests too.

```bash
curl -H "Authorization: Bearer etk_…" https://your-host/api/v1/devices
```

## Endpoints

| Method | Path | Description |
|---|---|---|
| GET | `/api/v1/sites` | All sites (id, name, timezone, address). |
| GET | `/api/v1/devices` | All devices: `{ devices: [{ id, name, model, deviceType, siteId, gatewayId, status, … }] }` — `deviceType` ∈ `meter\|inverter\|bess\|weather`, `status` ∈ `online\|offline` (liveness). Extra backward-compatible fields: gateway context (`gatewayUid`, `gatewayStatus`, …) and `effectiveSiteId` (own site ?? gateway site — the v6 coalesce rule). |
| GET | `/api/v1/devices/:id/latest` | The newest value of everything the device measures: `{ deviceId, ts, values, times }`. `ts` is the newest of them, `times` says for each one when it was measured: **not every value comes every time**, so look there before you act on one. `ts: null, values: {}, times: {}` when there is nothing yet. (The older `latest: { ts, values }` is still there.) |
| GET | `/api/v1/devices/:id/energy` | **Energy by intervals**, for settlement — see below. |
| GET | `/api/v1/devices/:id/telemetry` | **several measurements over time** (any telemetry keys, e.g. SoC trend) — see below. Requires `telemetry:read`. |
| PUT | `/api/v1/devices/:id/ems-plan` | **v9 Contract A: push an EMS plan** (upsert/supersede) — see below. |
| GET | `/api/v1/devices/:id/ems-plan` | **v9 Contract A:** the active plan covering now, else the next upcoming active plan, else `{ "plan": null }`. |
| GET | `/api/v1/tariffs` | The organization's tariffs, for their ids: `{ tariffs: [{ id, name, siteId, currency, timezone, enabled }] }` |
| PUT | `/api/v1/tariffs/:id/prices` | Import day-ahead prices for the built-in optimizer — see below. |
| GET | `/api/v1/openapi.json` | **§9.13: the OpenAPI 3.1 document** for everything in this table — see below. |
| GET | `/api/v1/alarms?status=` | Alarms, newest first (limit 500). `status`: `active` (default) \| `acknowledged` \| `resolved` \| `all`. |
| GET | `/api/v1/events` | **What has happened**, in one order: states of devices, alarms and commands — see below. |

## Energy intervals (ERP / billing)

`GET /api/v1/devices/:id/energy?from=<ISO8601>&to=<ISO8601>&bucketMin=<15..1440>`

Energy of one device by intervals, for settlement and for an ERP (for example
from a scheduled function). Intervals are whole ones **from midnight UTC**
(multiples of `bucketMin`), one after the other from `floor(from)` to `ceil(to)`.
Every interval is there, also one that nothing is known about.

| Param | Required | Rule |
|---|---|---|
| `from` | yes | ISO8601; must be `< to`; range ≤ 31 days |
| `to` | yes | ISO8601 |
| `bucketMin` | no (default 60) | integer, 15..1440 |

Which energies there are depends on the kind of device; the others are `null`:

| Field | Kind of device | From the counter |
|---|---|---|
| `importKwh`, `exportKwh` | meter | `energyImportKwh`, `energyExportKwh` |
| `producedKwh` | inverter | `energyTotalKwh` |
| `chargedKwh`, `dischargedKwh` | battery, and an inverter with a battery | `chargeEnergyTotalKwh`, `dischargeEnergyTotalKwh` |

Energy is the difference of the counters, and what they show between two
intervals is divided between them, so that the intervals of a day add up to the
day. A counter that starts again goes on from there, a reading that cannot be
true (more than the device could have done) is left out. A device without any
counter gets its energy from its power; that is an estimate.

`avgPowerKw` is the average power: `activePowerKw`, for a battery
`batteryPowerKw`, where + is discharging. It can go back as far as you like:
quarter-hours are kept for good.

**`quality` says how well the energy is known:**

| `quality` | Meaning |
|---|---|
| `measured` | The counters were read throughout |
| `estimated` | There are energies, but for more than a tenth of the interval nothing was read and they were spread evenly over it, or they are made from the power |
| `missing` | Nothing is known; the energies are `null` |

Response 200 (at most 31 d × 15 min = 2976 intervals):

```json
{
  "deviceId": 1,
  "from": "2026-08-09T00:00:00.000Z",
  "to": "2026-08-10T00:00:00.000Z",
  "bucketMin": 60,
  "buckets": [
    { "ts": "2026-08-09T00:00:00.000Z", "importKwh": 14.974, "exportKwh": 0, "producedKwh": null, "chargedKwh": null, "dischargedKwh": null, "avgPowerKw": 15.01, "quality": "measured" },
    { "ts": "2026-08-09T01:00:00.000Z", "importKwh": null, "exportKwh": null, "producedKwh": null, "chargedKwh": null, "dischargedKwh": null, "avgPowerKw": null, "quality": "missing" }
  ]
}
```

| Status | Condition |
|---|---|
| 400 | missing/unparsable `from`/`to`, `from >= to`, range > 31 days, `bucketMin` not an integer in 15..1440, non-numeric device id |
| 401 | missing/garbage/revoked/**expired** Bearer key |
| 403 | key scopes don't include `read` |
| 404 | unknown device id |

## History of measurements

`GET /api/v1/devices/:id/telemetry?from=<ISO8601>&to=<ISO8601>&keys=<a,b,…>&bucketMin=<1..1440>`

The **averages of any measurements** of one device over time — for trends (state
of charge, power, temperature, …); for energy use the route above. Requires the
**`telemetry:read`** scope in addition to `read`.

| Param | Required | Rule |
|---|---|---|
| `from` | yes | ISO8601; must be `< to`; range ≤ 31 days |
| `to` | yes | ISO8601 |
| `keys` | yes | 1–16 comma-separated metric keys, each matching `/^[A-Za-z][A-Za-z0-9_]{0,63}$/` |
| `bucketMin` | no (default 15) | integer, 1..1440 |

Keys are the names that `/latest` answers with (`activePowerKw`, `voltageL1`,
`socPercent`, `batteryPowerKw`, …).

Intervals are whole ones **from midnight UTC**, and **all of them are there**, from
`floor(from)` to `ceil(to)`: without a sample every key is `null` and `samples` is
`0`, so that a measured `0` ("the battery was idle") and "no data" cannot be
mistaken for each other.

Samples are kept for `TELEMETRY_RAW_DAYS` (90 days, or what the organization has
set), averages of a quarter of an hour for good. Older intervals shorter than that
get the average of their quarter-hour and say so: `"estimated": true`.

```bash
curl -H "Authorization: Bearer etk_…" \
  "https://your-host/api/v1/devices/42/telemetry?from=2026-08-13T00:00:00Z&to=2026-08-14T00:00:00Z&keys=socPercent,batteryPowerKw&bucketMin=15"
```

Response 200 (worst case 31 d × 1 min = 44 640 buckets):

```json
{
  "deviceId": 42,
  "from": "2026-08-13T00:00:00.000Z",
  "to": "2026-08-14T00:00:00.000Z",
  "bucketMin": 15,
  "keys": ["socPercent", "batteryPowerKw"],
  "buckets": [
    { "ts": "2026-08-13T00:00:00.000Z", "values": { "socPercent": 61.2, "batteryPowerKw": 0 }, "samples": 15 },
    { "ts": "2026-08-13T00:15:00.000Z", "values": { "socPercent": null, "batteryPowerKw": null }, "samples": 0 }
  ]
}
```

| Status | Condition |
|---|---|
| 400 | missing/unparsable `from`/`to`, `from >= to`, range > 31 days, missing/empty `keys`, more than 16 keys, a key failing the whitelist, `bucketMin` not an integer in 1..1440, non-numeric device id |
| 401 | missing/garbage/revoked/**expired** Bearer key |
| 403 | key scopes don't include `read` + `telemetry:read` |
| 404 | unknown device id **or not in the key's org** |

## Events

`GET /api/v1/events?kinds=<state,alarm,command,automatic>&device=<id>&site=<id>&from=<ISO8601>&to=<ISO8601>&limit=<1..500>&cursor=<…>`

What has happened, the newest first; every parameter can be left out. What is in it and
where its times come from: [`events.md`](events.md).

```json
{
  "events": [
    {
      "id": "1798890711593_1_25",
      "at": "2027-01-02T11:51:51.593Z",
      "kind": "alarm",
      "device": { "id": 18, "name": "Roof inverter" },
      "gateway": { "id": 7, "name": "G30 South" },
      "site": { "id": 2, "name": "Factory South", "timezone": "Europe/Skopje" },
      "what": { "type": "raised", "alarmId": 25, "severity": "critical", "message": "The device reports: Fault (code 256)", "suppressed": null },
      "by": null,
      "text": "The device reports: Fault (code 256)"
    },
    {
      "id": "1798890711593_0_3",
      "at": "2027-01-02T11:51:51.593Z",
      "kind": "state",
      "device": { "id": 18, "name": "Roof inverter" },
      "gateway": { "id": 7, "name": "G30 South" },
      "site": { "id": 2, "name": "Factory South", "timezone": "Europe/Skopje" },
      "what": {
        "type": "state", "metric": "statusCode", "name": "State", "was": 128, "value": 256, "bits": false,
        "come": [{ "code": 256, "text": "Fault", "level": "critical" }], "gone": [{ "code": 128, "text": "Running, derated" }],
        "tooMany": false
      },
      "by": null,
      "text": "State: Fault (before: Running, derated)"
    }
  ],
  "nextCursor": "1798890711593_0_3"
}
```

| `kind` | `what.type` | Also in `what` |
|---|---|---|
| `state` | `state` | `metric`, `name`, `was`, `value`; `come` and `gone`: the states that began and ended, in the words of the device's profile |
| `alarm` | `raised`, `acknowledged`, `closed` (by a person), `over` (by itself) | `alarmId`, `severity`, `message`, `suppressed` (why nobody was told) |
| `command`, `automatic` | `command` | `key`, `name`, `value`, `unit`, `source` (the strategy, or `null`), `status`, `detail` |
| `command` | `stop`, `release` | `reason`, `status`, `detail` |

`status` is `ok` (the device confirmed it), `failed` (it did not), `refused` (the platform
did not send it) or `sent` (no answer yet). `device` is `null` for an alarm about a
gateway, and its `name` is `null` when the device has been deleted.

`nextCursor` leads to the page before, also when something has been added meanwhile, and
is `null` on the last one. An event can be added **later than its time**: to keep a copy,
ask again for the last half hour and go by `id`.

## EMS plans (v9 Contract A — optimizer push)

`PUT /api/v1/devices/:id/ems-plan` pushes a time-boxed **step-function
setpoint series** for one BESS device — designed for the VoltTrade portfolio
optimizer, but any integration with a valid key can use it.

**Sign convention: `kw > 0` = discharge, `kw < 0` = charge, `0` = idle**
(the platform's sign everywhere; how the device counts is settled in its
profile). The EMS controller keeps to what the battery's profile and its own
settings allow.

```bash
curl -X PUT -H "Authorization: Bearer etk_…" -H "Content-Type: application/json" \
  -d '{
        "validFrom": "2026-08-12T00:00:00Z",
        "validTo":   "2026-08-13T00:00:00Z",
        "source":    "volttrade",
        "setpoints": [
          { "ts": "2026-08-12T00:00:00Z", "kw": -30 },
          { "ts": "2026-08-12T11:00:00Z", "kw": 50 },
          { "ts": "2026-08-12T17:00:00Z", "kw": 0 }
        ],
        "minSoc": 10,
        "maxSoc": 95
      }' \
  https://your-host/api/v1/devices/42/ems-plan
# → 200 { "planId": 7, "status": "active", "superseded": 1,
#         "minSoc": 10, "maxSoc": 95, "warnings": [] }

curl -H "Authorization: Bearer etk_…" https://your-host/api/v1/devices/42/ems-plan
# → 200 { "plan": { "id": 7, "meterId": 42, "orgId": 1, "source": "volttrade",
#                   "validFrom": "…", "validTo": "…", "setpoints": [ … ],
#                   "status": "active", "createdAt": "…" } }
```

| Field | Rule |
|---|---|
| `validFrom` / `validTo` | ISO8601; `validTo > validFrom`; span ≤ 48 h |
| `source` | optional string ≤ 64 chars (default `"unknown"`) — attribution tag, echoed in the command audit trail as `plan:<source>` |
| `setpoints` | 1..192 entries, sorted non-descending by `ts`, every `ts` within `[validFrom, validTo]`, `kw` finite with \|kw\| ≤ 100 000 |
| `minSoc` / `maxSoc` | optional, percent 0..100, `minSoc < maxSoc` — kept to on top of the battery's own limits |

**`warnings`** say what will not be carried out as written — for example that the
plan asks for more than the battery can deliver, or for charging from one that
can only be told to discharge. The plan is stored all the same.

**Semantics:** upsert — every existing `active` plan of the same device whose
window overlaps `[validFrom, validTo)` is atomically marked `superseded`
(response counts them), then the new plan is inserted `active`.

**Execution:** a plan covering now says what the battery does, with the kw of
the last setpoint with `ts ≤ now` (step function); without one the schedules do.
Peak shaving can raise that, and the limit of the grid connection takes back what
would cross it. A battery under an emergency stop, or outside its state-of-charge
limits, stays at rest. Every write goes through the same checks and the same
record as one by a person (`commands`, `origin` = `plan:<source>`).

When a plan ends and nothing follows, the battery is brought back to 0 kW — so an
optimizer that stops pushing leaves it at rest, not at its last setpoint. A plan
pushed here has priority over the built-in tariff optimizer.

| Status | Condition |
|---|---|
| 400 | unparsable/missing `validFrom`/`validTo`, `validTo <= validFrom`, span > 48 h, bad `source`, setpoints not 1..192 / unsorted / `ts` outside the window / non-finite or \|kw\| > 100 000, bad `minSoc`/`maxSoc`, non-numeric device id, non-JSON body |
| 401 | missing/garbage/revoked/**expired** Bearer key |
| 403 | key scopes don't include `control` **and** `ems:write` |
| 404 | device unknown **or not in the key's org** |

## Prices for the built-in optimizer

`PUT /api/v1/tariffs/:id/prices` imports the prices of a day-ahead market. The
tariff optimizer then plans every battery of the tariff's site with them.

```bash
curl -X PUT -H "Authorization: Bearer etk_…" -H "Content-Type: application/json" \
  -d '{
        "source": "day-ahead",
        "prices": [
          { "start": "2026-08-13T00:00:00Z", "importPrice": 0.084, "exportPrice": 0.061 },
          { "start": "2026-08-13T01:00:00Z", "importPrice": 0.079, "exportPrice": null }
        ]
      }' \
  https://your-host/api/v1/tariffs/3/prices
# → 200 { "imported": 2 }
```

Prices are **per kWh**, in the currency of the tariff — markets publish them per
MWh. They may be negative. `start` is the beginning of an hour or of a quarter of
an hour; a price that is already there is replaced. `exportPrice: null` means that
what is fed in is not paid for. Hours without an imported price fall back to the
tariff's own periods.

## Rate limits (§9.13)

Per **key** and per **scope**, not per key alone: a telemetry range scan, a
device listing and an EMS plan push do not cost the same, and one shared
allowance would have to be priced at the dearest of them — throttling the cheap
calls for no reason.

| Scope charged | Default | Env override |
|---|---|---|
| `read` (every GET, and the fallback for anything unrecognised) | 120/min | `RATE_READ_PER_MIN` |
| `telemetry:read` (`GET /devices/:id/telemetry`) | 60/min | `RATE_TELEMETRY_PER_MIN` |
| `control` (every non-GET) | 30/min | `RATE_CONTROL_PER_MIN` |
| `ems:write` (`PUT /devices/:id/ems-plan`, `PUT /tariffs/:id/prices`) | 30/min | `RATE_EMS_WRITE_PER_MIN` |

A route is charged against the **most specific** scope it requires, so a
telemetry call is billed to `telemetry:read` and not also to `read`.

Every response carries:

```
X-RateLimit-Limit:     120      # requests per minute for the charged scope
X-RateLimit-Remaining: 117      # whole tokens left
X-RateLimit-Scope:     read     # which budget this request was billed to
```

Over the limit is `429` with `Retry-After` in seconds and
`{ "error": …, "retryAfter": N }`.

It is a **token bucket**, not a fixed window: a fixed window lets a caller
spend a full quota at 11:59:59 and another at 12:00:00 — twice the published
rate, at the worst possible moment. Refill is continuous, and burst equals the
per-minute rate, so a client that has been quiet may spend a minute's worth at
once (which is what a batch job looks like) and no more.

Two deliberate behaviours worth knowing:

- Buckets live in the database, so the published number is the number across
  every replica, and it survives a deploy.
- The limiter **fails open**. If its own bookkeeping is unavailable, requests
  are allowed. It exists to bound abuse, not to become a second thing that can
  take the API down.

Unauthenticated and scope-rejected requests are never charged, so nobody can
drain a key's quota by guessing at its id.

## OpenAPI (§9.13)

`GET /api/v1/openapi.json` returns an OpenAPI 3.1 document for everything
above. It sits behind the same Bearer key as every other route: an integrator
has a key by the time they need the spec, and an open endpoint enumerating the
surface is a gift to anyone probing.

The document is hand-written (`api/rest/openapi.ts`) — nothing in this stack
generates one, since the REST surface is Hono handlers rather than a
schema-first framework. What keeps it honest is
`api/rest/openapi-routes.test.ts`, which walks the routes Hono has actually
registered and fails in **both** directions: a route with no spec entry, and a
spec entry for a route that no longer exists. The second is the one that bites,
because a client generated from it discovers the 404 in production.

## Responses & errors

- `200` — JSON body with a single top-level collection key (`sites` / `devices` / `alarms` / `events`), `{ deviceId, ts, values, … }`, or the energy-intervals envelope.
- `400` — bad parameter (e.g. invalid `status` value or non-numeric device id).
- `401` — missing/garbage/revoked key, or key past its `expiresAt` (`API key expired`). A revoked key is refused at once.
- `429` — rate limit exceeded for the scope this route charges against; see **Rate limits** above. `Retry-After` says when to come back.
- `403` — the key's scopes don't cover the route's required scope (`read` for GET, `control` for PUT/POST/DELETE, plus `telemetry:read` for the telemetry endpoint and `ems:write` for plans and prices). A key without scopes (from before there were any) can only read.
- `404` — unknown device id.

## Key management (admin, via tRPC)

| Procedure | Type | Notes |
|---|---|---|
| `apiKeys.create` | mutation | `{ name, expiresAt?, scopes?, orgId? }` → returns `{ key }` **once**; `expiresAt` is an ISO8601 datetime in the future, `scopes` a subset of `["read", "control", "telemetry:read", "ems:write"]` (none = read only). A platform administrator who sees all organizations has to say for which one (`orgId`) |
| `apiKeys.list` | query | id, name, prefix, createdAt, lastUsedAt, revokedAt, expiresAt, scopes, orgId, orgName |
| `apiKeys.revoke` | mutation | `{ id }` |

`lastUsedAt` is updated at most once per minute per key.

## Outbound webhooks (§9.15)

Push instead of poll, and a different thing from a webhook *notification
channel*: a channel is a way to tell a person, a subscription is a way to tell
a system. Three differences follow from that.

**Signed.** Every delivery carries:

```
X-VoltTrade-Signature: t=<unix seconds>,v1=<hex hmac-sha256>
X-VoltTrade-Delivery:  <delivery id>
X-VoltTrade-Event:     <event name>
```

`v1` is HMAC-SHA256 over the exact string `` `${t}.${rawBody}` `` keyed with the
subscription's signing secret. The timestamp is **inside** the MAC on purpose:
signing the body alone would leave a captured request valid forever, because it
could be replayed unchanged. Verify like this:

1. Read the **raw body bytes**. Do not `JSON.parse` and re-serialize — key
   order does not survive the round trip, and the signature is over the bytes.
2. Recompute the MAC and compare in **constant time**.
3. Only then check the clock, and reject anything more than **300 seconds**
   away from now in either direction. Checking the clock first tells an
   attacker which timestamps you accept without them ever holding the secret.

**Queued.** A delivery row is written before anything is sent, so a process
that dies mid-send resumes instead of losing the event. Failures are retried
with exponential backoff and ±25% jitter — 10s, 20s, 40s … capped at an hour,
13 attempts, a little over four hours in total — after which the delivery is
given up (`dead`) and can be sent again by hand once the receiver is fixed. A
`Retry-After` in the answer is kept to, up to an hour, by everything that waits
for that receiver.

`2xx` is success. `5xx`, a timeout (10 s), a connection error, `408`, `425` and
`429` are retried. Every other `4xx` is treated as permanent: the receiver is
saying the request is wrong, and sending the identical bytes again will not make
it right. Redirects are **not followed**: enter the final address.

Delivery is **at-least-once**. A response lost after you committed looks
exactly like a failure from our side, so deduplicate on `X-VoltTrade-Delivery`,
which is stable across retries of the same event.

**Body.**

```jsonc
{
  "id": 1234,                       // delivery id, == X-VoltTrade-Delivery
  "event": "alarm.raised",
  "at": "2026-03-10T09:00:00.000Z", // when the event happened, not when sent
  "data": { /* per-event fields */ }
}
```

The body is frozen when the event happens, not rebuilt at send time: an alarm
that has since resolved is never re-delivered as `raised` carrying a resolved
body.

**Events.**

| Event | When |
|---|---|
| `alarm.raised` | An alarm was raised, whatever it is about, and people are told |
| `alarm.suppressed` | An alarm was raised, but nobody is told because of planned work or a silence (`suppressedReason`, `suppressionScope`). Published deliberately: that somebody decided not to be woken does not mean that nothing happened. `alarm.raised` follows if it is still there when the silence ends |
| `alarm.acknowledged` | Somebody has acknowledged it |
| `alarm.resolved` | It is over. `resolvedBy` is `"condition"` when it ended by itself and `"person"` when somebody closed it |
| `command.executed` | A command was given to a device, with its outcome — also when it was *refused* by the whitelist, the verification gate, the range or an emergency stop. A setpoint that the energy management writes once more to be sure is told only when the device does not take it |

The `data` of all alarm events has the same fields, so one alarm can be followed
by its `alarmId`:

```jsonc
{
  "alarmId": 812, "ruleId": 14,          // ruleId: null when no rule raised it
  "meterId": 9, "meterName": "Main meter",
  "gatewayId": null, "gatewayName": "Hall 1",   // gatewayId: only when it is about the gateway itself
  "siteId": 3, "siteName": "Factory North",
  "metric": "voltageL1", "value": 256.1, "threshold": 253,
  "severity": "warning", "status": "active",
  "message": "Overvoltage: Voltage L1 is 256.1 V, above 253 V",
  "triggeredAt": "2026-03-10T09:00:00.000Z", "acknowledgedAt": null, "resolvedAt": null
}
```

`command.executed` has `commandId`, `meterId`, `meterName`, `gatewayId`, `key`,
`value`, `status`, `detail`, `userId` and `origin` (who gave it: `null` = a
person, otherwise the part of the energy management).

**Management (admin, via tRPC).**

| Procedure | Type | Notes |
|---|---|---|
| `webhooks.create` | mutation | `{ name, url, events[], orgId? }` → returns `{ id, secret }`; the secret is shown **once**. A platform administrator who sees all organizations has to say for which one, or `null` for what happens in any of them |
| `webhooks.list` | query | Everything except the secret, plus `consecutiveFailures`, `lastSuccessAt`, `lastError` |
| `webhooks.update` | mutation | `{ id, name?, url?, events?, enabled? }` |
| `webhooks.rotateSecret` | mutation | `{ id }` → `{ secret }`, keeping the subscription's delivery history |
| `webhooks.deliveries` | query | `{ subscriptionId?, status?, limit }` |
| `webhooks.redeliver` | mutation | `{ ids[] }` — send given-up deliveries again |

A subscription is **never disabled automatically**, however long it has been
failing. An integration that switches itself off is how a customer discovers,
weeks later, that their system stopped receiving alarms; the failure count is
surfaced instead and a human decides.

The address has to be `https://` and must not lead into the platform's own
network. This is checked for the very address a connection is made to, at every
attempt: a name that led elsewhere when the subscription was made can be pointed
inside afterwards.

## Data export, retention and deletion (§9.14)

Not part of the REST API — these are tRPC procedures on `orgs` plus one plain
HTTP download route — but an integrator asking "how do we get our data out" and
"how long do you keep it" ends up here, so they are documented together.

**Export.** `orgs.requestExport` queues a build; `orgs.exports` lists them;
`orgs.exportLink` issues a short-lived URL, and `GET /api/exports/:token`
streams the archive. Admin, not superadmin: making it superadmin-only would
route every "give us our data" request through whoever holds the platform
account.

The archive is NDJSON — one JSON object per line, so a reader can process it
incrementally:

```
{"_export":7,"_org":3,"_orgName":"…","_generatedAt":"…","_includesTelemetry":true,"_range":{…}}
{"_table":"sites","_rows":"streamed"}
{"id":1,"name":"…",…}
{"_table":"sites","_rows":1}
…
{"_export":7,"_complete":true,"_rows":{"sites":1,"gateways":2,…}}
```

Every table opens with a line that has `"_rows":"streamed"` and closes with one
that has the number of rows. **A file without the `_complete` line at the end is
not whole.** The same counts are stored with the export and shown beside it.

It contains everything the organisation owns: sites, gateways, devices and the
profiles of the models it uses, users and memberships, energy management
(schedules, plans, peak shaving, connection limits, tariffs with their prices,
battery economics and health), reports, maintenance windows, sign-offs, alarms
with their notifications, every change of a device's state, every command that was
given, also to devices that have been deleted since, and the audit log. Measurements are added when asked for with a range of dates, times in UTC:
the samples, as far back as there are any, and the quarter-hours
(`telemetrySummaries`).

What opens a door is **not** in it: password hashes, MFA secrets, API key
hashes, and where webhooks and notification channels send to (a Telegram target
carries the token of the bot).

A build that fails deletes its half-written file: an incomplete archive looks
like data and is not. One that was interrupted because the server stopped is
marked as failed, and can be requested again.

Archives are removed from disk after `EXPORT_TTL_HOURS` (default 72), and the
download token expires after `EXPORT_DOWNLOAD_TTL_MIN` (default 15) because it
travels in a URL, and URLs end up in proxy logs and browser history. Ask for
another link whenever you need one.

**Retention.** `orgs.setRetention` sets `telemetryRawDays` per organization;
NULL means the deployment default (`TELEMETRY_RAW_DAYS`, 90). Only the samples
are deleted. Before that, every quarter of an hour is summarised — averages,
lowest and highest values, what the counters showed — and these are kept for good:
energy and reports do not change when the samples go, charts of a time that long ago
have a point every quarter of an hour.

An organization that keeps its samples longer than the others really keeps them: its
devices are left out when the old ones are deleted.

**Deletion.** `orgs.scheduleDeletion` requires the organization's exact name
and schedules the purge `ORG_DELETION_GRACE_DAYS` (default 7) ahead;
`orgs.cancelDeletion` calls it off until then. It is scheduled rather than
immediate because an irreversible delete of a tenant's entire history executed
the instant somebody clicks has no way back from a misclick, and the grace
period is the feature. Deleting the organization you belong to is refused: it
would delete your own account mid-request and leave the purge half-done with
nobody able to sign in and finish it.

When it runs, devices the platform had set going are first brought back to rest
(afterwards nobody can); one that does not answer is logged and does not hold
the deletion up. Then it removes children before parents — telemetry and rollups
by device, then alarms, commands, EMS rows, channels, keys, devices, gateways,
sites, users, export archives, and finally the organization — and logs the
per-table counts. That log line is the only record afterwards, which is
precisely why it exists.

## Single sign-on (§9.12)

Not part of the REST API — it is a browser flow — but it is the question that
arrives with every procurement checklist, so it is documented here.

OpenID Connect, Authorization Code with PKCE. No implicit or hybrid flow: an
id_token in a redirect fragment is a credential in a URL.

**Setup.** Administration → Signing in. Register this redirect URI
with your provider:

```
https://<your-host>/api/auth/oidc/callback
```

Then supply the issuer, client id and secret, the authorization and token
endpoints and the JWKS URI. A provider is created **disabled**; enable it once
the values are checked.

**What is enforced on every sign-in.**

- `alg` must be RS256/384/512 or ES256/384. `none` is refused, and so is HS256:
  an HMAC id_token is verified with the *client secret*, so accepting both
  symmetric and asymmetric algorithms lets an attacker who holds the secret
  sign their own tokens.
- The signature must verify against a key published in your JWKS, matched by
  `kid`. There is no "use the only RSA key" fallback.
- `iss` must equal the configured issuer **exactly**.
- `aud` must contain the configured client id.
- `exp`/`iat` are checked with 60 seconds of skew.
- `nonce` must match the one minted for that login attempt.
- `email` must be present and `email_verified` must be true. Accounts here are
  keyed by email: an unverified address would let anyone who can register one
  at your IdP claim the matching account.

**What SSO does not do.** It proves who somebody is; it grants nothing. The
role is never read from the token — no `groups`, `roles` or `role` claim is
consulted — because group-to-admin mapping depends on your group hygiene being
perfect and the failure mode is self-granted administration of a system that
controls plant. New accounts get the provider's configured default role, and
admin stays a local decision. A disabled account stays disabled.

Automatic provisioning requires an allowed-domain list. An empty list is
refused rather than read as "any domain", which against a public IdP would
hand an account to the internet.

**The caveat.** This is the one feature in the system that cannot be verified
end to end in CI, because a build runner has no identity provider. Everything
that decides whether a token is trusted — signature, algorithm, issuer,
audience, expiry, nonce, and the provisioning rules — is covered by
`tests/oidc.test.ts`, which generates its own RSA and EC keys, signs its own
tokens and asserts that each tampering is refused. The round trip to your
provider is not covered. Test against a staging tenant before enabling it in
front of users, and note that password login is never removed: a misconfigured
provider must not become an outage.

## Notes

- Alarm **webhooks**: prefer the signed subscriptions above (§9.15). A
  notification channel with a web address also gets alarms as JSON, but unsigned
  and only for as long as a person would want to be told: the right tool for a
  chat hook, not for an integration. See [`alarms.md`](alarms.md).
- Rate limiting is built in as of §9.13 (per key, per scope — see above). A
  reverse proxy in front is still worth having for TLS and for bounding
  unauthenticated traffic, which never reaches a bucket by design.
- Kept true by `tests/rest-measurements.test.ts`, `tests/other-systems.test.ts` and
  `api/rest/openapi-routes.test.ts`.
