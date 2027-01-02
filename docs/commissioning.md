# Commissioning: site onboarding end-to-end (D9)

From a fresh deployment to live telemetry, alarms and users. UI page names
match the app sidebar; script/env names match this repo.

## 0. Prerequisites

- The stack is running: `README.md`, "Production". It created the device
  profiles and the first administrator (`ADMIN_EMAIL`); a generated password is
  in `docker compose -f docker-compose.prod.yml logs migrate`. Change it after
  the first login.
- The real certificate is in `deploy/certs`. Gateways check the same one on
  port 8883.
- Decide on `MQTT_AUTO_PROVISION` (step 2).

## 1. Create the site

Gateways page → **Sites** → New site: name + timezone. The timezone decides
where a day begins in reports, and when schedules and tariff periods run.

## 2. Register the gateway

Three ingestion paths — pick per device reachability:

| Path | When | What to do |
|---|---|---|
| **G30** (MQTT JSON) | gateway publishes parsed JSON | Gateways page → New gateway: **uid** (must match the gateway's published uid), name, model `G30`, assign site. Configure the gateway to mqtts://your-host:8883 with the pinned CA (`docs/tls.md`). |
| **C30** (transparent Modbus RTU) | RS-485 meters/inverters behind the gateway | Same, model `C30`, transport `transparent`. Raw RTU frames ride `d2g/{uid}` up / `g2d/{uid}` down. |
| **Direct TCP** (no gateway) | inverter/BESS with LAN dongle, port 502 reachable | Skip gateway creation — the Modbus TCP poller talks to the device directly. An address that leads back to the platform's own server is refused; `MODBUS_TCP_DENY` and `MODBUS_TCP_ALLOW` in `.env` say what else is. |

**Broker account.** The broker refuses anonymous clients, and an account may
only publish under its own UID and read its own commands
(`deploy/emqx/acl.conf`). Create one per gateway, with the gateway's UID as the
username — in the EMQX dashboard (Access Control → Authentication → Users), or:

```bash
API=http://127.0.0.1:18083/api/v5
TOKEN=$(curl -s $API/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$EMQX_ADMIN_PASSWORD\"}" | sed 's/.*"token":"\([^"]*\).*/\1/')
curl "$API/authentication/password_based%3Abuilt_in_database/users" \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"user_id":"867156067806820","password":"…"}'
```

Enter the UID as username, the password, and `your-host:8883` with TLS in the
gateway. The dashboard listens on the server itself only; reach it through an
SSH tunnel (`ssh -L 18083:127.0.0.1:18083 server`).

**Zero-touch onboarding:** with default env, an unknown gateway that
publishes to the broker is auto-provisioned (model inferred from the topic).
For controlled rollouts set `MQTT_AUTO_PROVISION=0` and create gateways
manually as above.

The gateway row flips online once its first message arrives (liveness is
tracked from traffic; the Gateways page shows status).

## 3. Register meters / devices with model profiles

Devices page → New device:

1. **Model profile** — pick from the dropdown (device_profiles library:
   SEM2250/SEM3250/PEM3000 meters, huawei-sun2000, sungrow-sg-sh,
   sma-sunspec, fronius-sunspec, esmu-bams-stack/string, sunspec-* …). The
   profile supplies the register map, protocol (rtu/tcp), what the numbers of
   states and faults mean, and any controllable whitelist. Wrong model = garbage
   values; verify the map against the vendor doc (*Source* says where it is from,
   see [`profiles.md`](profiles.md)). The library is shared by every
   organization and only a platform administrator changes it. When a map does
   not fit, make a copy (Settings → Device profiles → Make a copy), verify the
   copy with one device, and only then move the others to it.
2. **Attachment** — either a gateway + Modbus **unit id / bus address**
   (C30: RS-485 slave address; ESMU strings: unit id = string no. + 1 per
   the profile notes), or **host/port** for direct TCP (poller). Set
   `pollIntervalSec` for TCP devices (keep < 30 s for ESMU — it drops idle
   sockets at 30 s).
3. Save. TCP devices are picked up by the poller supervisor within 30 s.

### Test connection

Devices page → device form → **Test connection**
(`meters.testConnection` → `api/poller/test-connection.ts`): reads the first
block of registers of the selected profile from the device, over the network or
through its C30. Use it before leaving the site — it catches wrong host/port,
unit id and base-address assumptions (e.g. SunSpec 40000 vs 50000 block; see
the profile notes). A G30 reads its devices by itself and cannot be asked: the
test then says whether the gateway is connected.

### Changing or removing a device

The device page has **Edit** and **Delete**. A device that the platform has set
going is brought to rest before its address or its profile changes, or it is
deleted. When it does not confirm that, you are asked once more: go on only if
it is really gone, or switched off on site.

## 4. Verify telemetry

- **Dashboard** — live power per site/gateway; values should appear within
  one poll/report interval (gateways: the device's own reporting cadence).
- **Device detail page** — latest values map with the profile's keys/units,
  plus history charts. Sanity-check magnitudes (kW vs W, kWh counters).
- **Reports page** — daily energy report once a full hour has rolled up.
- Cross-check with a simulator before field rollout:
  `npx tsx scripts/device-simulator.ts` / `scripts/simulator.ts`,
  or the e2e harnesses `scripts/test-esmu-e2e.ts`, `scripts/test-pv-e2e.ts`.
- No data? Check `/metrics` (`enertrek_telemetry_rows_*`), the platform
  watchdog alarms (Alarms page), and the gateway's MQTT auth/TLS handshake.

## 5. Alarms

1. **Who is told.** Settings → Notifications → add a channel (email, Telegram or
   a web address) and use *Send a test*. Add a second one that is told *if nobody
   reacts*. Without a channel alarms are only shown on the page.
2. **Rules.** Alarms → Rules. Every organization starts with rules for voltage
   and frequency; adjust their limits, and add rules for one device where it needs
   its own (temperature, state of charge, power). *Does not change* finds a
   register that stands still while the device goes on reporting.
3. A device or gateway that stops reporting raises an alarm without a rule.
4. **Try it.** Set a limit that is certain to be passed, wait for the message,
   then put it back; or silence the site as *planned work* until it is handed over.

How it all works: [`alarms.md`](alarms.md).

## 6. Users & roles

Administration → People (admin only). Roles:

| Role | Can |
|---|---|
| `viewer` | look at dashboards, reports and alarms |
| `operator` | also handle alarms, maintenance windows and suppressions, and **give commands** |
| `engineer` | also set up sites, gateways, devices, profiles, alarm rules, limits, schedules and reports |
| `admin` | also decide about people, API keys, webhooks, exports and the record of actions |

Create one admin, then an account for each person — shared logins defeat the
record of who did what. For external integrations create **API keys**
(Administration → Other systems, shown once) and use the REST v1 API
(`docs/api-v1.md`).

## 7. Control readiness (optional)

Only models whose profile declares a `controllable` whitelist accept
setpoints (e.g. `activePowerLimitPct` for curtailment of SunSpec inverters), and
only after the profile has been verified on a real device (Settings → Device
profiles → Verify). For batteries read `docs/profiles-bess.md` first.

Every setpoint is read back and compared, directly over Modbus TCP and through a
C30 alike; "ok" means that the device holds it. A device behind a G30 takes no
setpoints.

Before you hand over, with somebody at the device:

1. **Emergency stop** (device page) while the battery runs: it goes to zero and
   nothing can start it until the stop is lifted. If zero was not confirmed, the
   page says so — then switch the battery off by hand.
2. **Pull the network cable** while the battery runs. A battery with a watchdog
   (`docs/profiles-bess.md` §4.5) stops by itself; one without keeps its last
   setpoint until the connection is back. Write down which one yours is.
3. **Connection limit** (EMS page): set it a few kW below the present exchange and
   watch the inverters being limited, then set the real value.

Deleting a device brings it to rest first. Something else that depends on it —
a connection limit it measures, peak shaving that follows it — has to be changed
before.

## 8. Handover checklist

- [ ] Gateway(s) online, devices decoding sane values for 24 h
- [ ] Hourly rollup + daily report match meter display readings
- [ ] Alarm rules + one notification channel tested end-to-end (force a breach)
- [ ] Named users created; default admin password changed
- [ ] Nightly backup cron installed (`docs/runbook-backup-dr.md`)
- [ ] TLS on both surfaces (`docs/tls.md`); `/metrics` behind proxy auth
- [ ] Operator runbook handed over (`docs/runbook-operators.md`)
