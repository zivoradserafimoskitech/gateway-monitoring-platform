# Device profiles

A profile says what the devices of one model say: in which registers what is
found, what follows from it, what the numbers of its states mean, and which
registers may be written. Settings → Device profiles has them all.

What a **battery** needs so that it can be controlled is in
[`profiles-bess.md`](profiles-bess.md); how readings reach the platform in
[`protocols.md`](protocols.md).

## The library

`db/device-profile-library.ts` has the profiles that come with the platform. The
column *Source* says how much they are worth:

| Source | |
|---|---|
| from the maker | taken from the maker's own document, or from the SunSpec standard |
| from public sources | taken from programs that read such devices; compared with one or more of them |
| template | the quantities such a device has, without the registers. Nothing is read until somebody fills the addresses in |

Wherever it is from, whether it fits a certain device and its firmware is only
known from that device. Every profile therefore starts as *unverified*, and
**Verify** compares it with the real one before anything is written through it.

Shared profiles are changed by platform administrators only. Everybody else makes
a copy of their own.

### When the library changes

An update of the platform may bring a corrected definition. `db:setup`

- puts it in place where the shared profile is as the library had it at some
  time (`db/profile-history.ts`), is unverified, and may not be commanded;
- leaves every other one alone, and the page marks it as *corrected in the
  library*. **Take from the library** puts the definition in place. If automatic
  control goes by something that is then read in another way, the devices are
  brought to rest first and wait for the profile to be verified again.

Whoever changes an entry of the library runs `tests/profile-library.test.ts`: it
says which fingerprint to add to the history.

## Registers

| Field | |
|---|---|
| Key | One that the platform knows (`contracts/metric-names.ts`), or a new one: a letter first, then letters, digits and `_`. Reports, limits and control go by the known ones |
| Register, function | The address as it is sent (PDU address, from 0). A document that counts holding registers from 40001 means 0 with its first. *Not known*: nothing is read, the value is only taken from JSON messages |
| Type, word order | `u16`, `i16`, `u32`, `i32`, `float32`. ABCD has the high word first, CDAB the low one |
| Scale, offset | Value = register × scale + offset |
| Unit | Known keys are in the unit at the end of their name: kW, not W. `W`, `Wh`, `var` and `VA` are converted in JSON messages only, so a register in watts has the scale 0.001 and the unit `kW` |
| Limits | What is outside them is no value. Set them where a wrong register would otherwise be believed |
| Only needed for a formula | Is read, and neither shown nor kept |

Equal units behind one address, such as the strings of a battery, have their
registers a fixed step apart: `strideFirstUnit` and `stride` in the CSV file.

## Worked out from them

What a device does not say but what follows from what it says. A formula has
numbers, keys of the profile, `+ − * / ^`, brackets and these functions:

| | |
|---|---|
| `abs(x)`, `min(a, b, …)`, `max(a, b, …)` | |
| `bit(x, n)` | bit *n* of a whole number, counted from 0 |
| `bits(x, from, count)` | the number in *count* bits from bit *from* on: `bits(x, 8, 8)` is the upper byte |
| `pick(x, a, b, c, …)` | *a* when *x* is 0, *b* when it is 1, and so on; otherwise no value |

Examples from the library:

```
activePowerKw  = activePowerRaw * 10 ^ activePowerSf / 1000
batteryPowerKw = -batteryVoltageV * batteryCurrentA / 1000
batteryPowerKw = abs(batteryPowerRawKw) * pick(batteryDirection, -1, 1)
```

- Without one of its inputs there is no value, and so there is none for what a
  formula cannot answer (a division by zero).
- The result is in the unit of the platform, and battery power is positive when
  the battery discharges.
- Everything a formula needs has to come in the same answer. For Modbus TCP and
  for gateways that are polled, all registers of a device count as one. A module
  that reports by itself sends one block of registers at a time: a formula whose
  inputs lie in two blocks has no value there.

## What the numbers mean

For a state (*each number is one*) or a word of flags (*each bit is one*), one line
for each:

```
0 No fault
2 Door open !
12 Overtemperature !!
31 Battery disconnected !!!
* !
```

`!` at the end raises an alarm as information, `!!` as a warning, `!!!` as a
critical one. The line with `*` is about all numbers that are not listed. See
[`alarms.md`](alarms.md).

The texts are in English and shown in the language of the page when
`contracts/state-texts.mk.ts` has them. Others are shown as they are.

## As a CSV file

*Export CSV* writes one, *Import CSV* makes a new profile from one. Other column
names are understood too, and can be assigned by hand.

| Column | |
|---|---|
| `key`, `address`, `fc`, `type`, `scale` | needed; `address` may be `unknown` |
| `unit`, `min`, `max`, `description` | |
| `writable` | `yes`: may be written, within `min` and `max`. Both are then needed: what the device may be asked for, not what the register can hold |
| `wordSwap` | `yes`: low word first |
| `valueOffset`, `strideFirstUnit`, `stride` | |
| `helper` | `yes`: only needed for a formula |
| `formula` | the row is worked out: no address, function, type and scale |
| `states` | the lines from above in one cell; the first line is `bits` for a word of flags |

A value that is written somewhere else than it is read has two rows with the same
key. A file with a mistake is refused as a whole, and each mistake is shown with
its line. With a device chosen, the preview shows what every row reads there at
this moment.
