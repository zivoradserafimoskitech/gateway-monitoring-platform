# BESS device profiles: what a battery profile must contain

A checklist for whoever fills in a battery (BESS) profile. The energy
controller (`api/ems/controller.ts`) — connection limit, peak shaving, plans,
schedules, the tariff optimizer — can only command what the device's profile
declares. What it cannot tell from a profile it does not guess: the battery is
then shown as "cannot be commanded" instead of being commanded wrongly.

> **Before you type a single register address:** vendor register maps are
> proprietary documents. Never enter an address you cannot cite against the
> vendor's own documentation, revision included. An invented address on a read
> path yields wrong telemetry; on a **control** path it writes to an unknown
> register on a live battery. "Commonly used" is not a citation. Every
> imported profile must record its `sourceDocument` and starts life as
> `draft` — control is blocked on it until bench verification (see
> [Verification](#5-filling-one-in-import-and-verification)).

## 1. Required read keys

| Key | Used by |
|---|---|
| `socPercent` | **State-of-charge limits.** Where a battery, plan or schedule has a minimum or maximum, every strategy keeps to it; without a recent value the battery then stays at rest. The optimizer makes no plan without it. |
| `batteryPowerKw` | Monitoring, state of health, and the check of what the battery does with a setpoint. The platform counts **discharging as positive** everywhere (§4.1). A battery that only says voltage and current has it worked out by a formula ([`profiles.md`](profiles.md#worked-out-from-them)). |
| `activePowerKw` | Telemetry; the grid exchange when the device is itself the grid meter. |

If the hardware cannot expose one of these, say so in the profile notes and
treat the corresponding function as unavailable — do not substitute a
"close enough" key.

## 2. Recommended keys

Not required for control, but expected by the screens, alarm rules and reports.
Add them when the device exposes them:

- `sohPercent` — state of health
- `cellTempMaxC` — hottest cell temperature (derating/overtemp alarms)
- `bmsStatusCode` — BMS operating state, and `faultCode` — active fault or alarm
  code. When the vendor publishes what the numbers mean, enter it with them
  ([`profiles.md`](profiles.md#what-the-numbers-mean)): they are then shown in
  words, and those that are faults raise alarms
- `dischargeEnergyTotalKwh`, `chargeEnergyTotalKwh` — lifetime energy
  counters (daily energy reports, throughput accounting)

## 3. The power setpoint

The controller thinks in one number per battery: kW, positive = discharge.
`api/ems/power.ts` turns it into registers, in one of these shapes:

1. **One signed register**, under one of the names `chargeDischargePowerKw`,
   `activePowerSetpointKw`, `batteryPowerSetpointKw`, `batteryPowerKw`,
   `activePowerKw`.
2. **A register for each direction**: `chargePowerKw` and `dischargePowerKw`,
   both counted from zero upwards. The direction that is not wanted is set to
   zero first, so that the two never add up. With only one of them the battery
   can only be commanded that way.
3. **A name of the vendor's own**, when it is the only writable key in W or kW
   that can be set to zero, and the name does not say limit, max or min.

Rules for all of them:

- **`min`/`max` are the NAMEPLATE limits, not the register range.** A 100 kW
  inverter must not get `max: 32767` because the register is i16: the clamp
  protects the battery only if it expresses what the battery may be asked to
  do. For a signed register of a 100 kW unit that is `min: -100, max: 100`.
- **Zero must lie within the range.** A register that cannot be set to zero
  cannot stop the battery, and is not used for control.
- An inverter's production limit is a key of its own, `activePowerLimitPct`, in
  percent of rated power.

## 4. Cross-vendor variations you must resolve before saving

Resolve each against the vendor document *and* the physical unit, and record
the outcome in the profile notes. No values are asserted here for any vendor —
that is deliberate.

### 4.1 Sign convention

Positive power may mean charge **or** discharge — vendors disagree, and some
use different conventions on the read register and the write register of the
same device. Getting it backwards means charging at the evening peak while
believing to discharge: plausible on every dashboard, and expensive.

Verification (§5) settles both, on the real battery: the platform commands a
small discharge (5 % of the maximum), and the operator says what the battery
**does** — on its own display, or by the current on its cable.

- It charges instead: the setpoint counts the other way round. The platform
  turns it (a negative `scale`, or the two registers change places) and asks to
  try again.
- It discharges, but the platform reads a negative power: the reading counts
  the other way round. `dischargePositive` is recorded as "no", and from then on
  every value of `batteryPowerKw` from devices of this model is turned before it
  is stored, shown or used.

Values stored before that keep the sign they had.

### 4.2 Units and scale factors

`unit` says what the setpoint is in: `W` is converted to kW; anything else that
measures power is taken as kW. Percent of rating is **not** understood as a
battery setpoint. `scale` works in opposite directions on the two sides: a read
value is `register × scale`, a setpoint is written as `value × scale`. Confirm
both against the device display or the vendor tool — they do not necessarily
share a scale. A wrong one is visible the moment you preview the map (SoC reads
`6553.5`), but only if you look.

### 4.3 Mode / enable register — ⚠ not supported yet

Some vendors require a mode or enable register to be written **before** the
power setpoint takes effect (e.g. "external dispatch mode" must be active
first). The platform writes the setpoint only. Do not "solve" it by writing the
mode register once by hand and hoping it stays set: after a restart of the
device the setpoints would be accepted, confirmed by read-back, and ignored.

### 4.4 32-bit setpoints and byte order

`type` may be `u16`, `i16`, `u32`, `i32` or `float32`; the wide ones take two
registers and are written with FC16. For devices that send the low word first
set `wordSwap`. A definition that cannot be written — an `i32` with FC6, a range
that does not fit the register — is refused when the profile is saved, not when
the battery is waiting for the command. Every write is read back and compared.

### 4.5 Repeating, and the vendor's own watchdog

A setpoint is written when it changes and again every five minutes, because a
device may have been restarted or changed at its own display. That is not often
enough for a battery that falls back to idle unless it hears from its controller
every few seconds. For those a profile has a `watchdog` block: the register, the
value, how often (`intervalMs`), and after how long the device gives up
(`deviceTimeoutMs`). While the battery is under control the register is
refreshed at least three times within that time.

If the vendor offers such a watchdog, **use it**. It is the only thing that
stops a battery when the platform, or the line to it, is gone.

## 5. Filling one in: import and verification

A profile is filled in from the vendor's register-map document via the
**CSV import** (Settings → Device profiles → Import): columns
`key,address,fc,type,scale,unit,writable,min,max,description`, one row per
register, and a few more that are described in [`profiles.md`](profiles.md#as-a-csv-file). The import requires `sourceDocument` (vendor document name +
revision — not optional; when a map is wrong six months later, the first
question is which document it came from), shows a live preview of what each
key decodes to *right now* before saving (a wrong scale or byte order is
obvious there), validates against the standard profile rules (no overlapping
addresses, `min < max` on writable keys, supported types only), and always
creates the profile as **`draft`**.

Verification status gates control (`executeAndLog` refuses to write through
a `draft` profile):

| Status | Meaning |
|---|---|
| `draft` | Newly imported / unverified. Telemetry reads work — that is how you verify. Control writes are blocked, except under the admin-only `allowUnverifiedControl` override, which logs a WARNING audit entry on every write while set. |
| `bench_verified` | Set by completing the verification wizard on real hardware: **Settings → Device profiles → Verify** — (1) read verification of every key against plausible ranges, (2) what the battery does when it is told to discharge (§4.1), (3) control round-trip per writable key with raw + scaled values shown, (4) operator confirmation that `min`/`max` match the nameplate. Records `verifiedBy`, `verifiedAt`, firmware/serial in `verifiedNotes`, and clears `allowUnverifiedControl`. |
| `field_verified` | Set manually by an admin after the profile has run correctly on a live site for an agreed period. |

Do not treat verification as paperwork: steps 2 and 4 exist because the two
most dangerous profile errors — inverted sign and register-range `min`/`max`
— both pass every syntactic check and both command real power.

## 6. Checklist

- [ ] `sourceDocument` set (vendor document + revision); profile imported as `draft`
- [ ] `socPercent` mapped and reading plausibly (0–100)
- [ ] `batteryPowerKw` mapped
- [ ] `activePowerKw` mapped (or noted why the device cannot provide it)
- [ ] Recommended keys mapped where the device exposes them
- [ ] The power setpoint in one of the shapes of §3; the EMS page shows the battery with its range in kW, not "cannot be commanded"
- [ ] Setpoint `min`/`max` = **nameplate**, not register range, with zero in between
- [ ] Units/scale verified on reads **and** on the setpoint (kW vs W; 0.1 / 0.01 / 1)
- [ ] Mode/enable register needed? → not supported yet (§4.3), do not work around
- [ ] The vendor offers a watchdog? → `watchdog` set, and tried: with the platform switched off the battery stops by itself (§4.5)
- [ ] Bench verification completed (Settings → Device profiles → Verify) → `bench_verified`; both signs settled on the real battery
