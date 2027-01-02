# Events: what has happened, in one order

Changes of states, alarms and commands in one list, to the millisecond, so that it
can be seen what came first: the breaker opened, the battery reported a fault, the
platform set it to zero. The code is in `api/events/`.

It is on a page of its own (*Events*), the newest ten are on the page of every
device, and there is a CSV file and [`GET /api/v1/events`](api-v1.md#events) with the
same. The address of the page holds what is chosen: `/events?device=7&kinds=state,alarm`.

## What is in it

| Kind | What | Time |
|---|---|---|
| **State** | a device went from one state to another: *Running → Fault*, *Breaker closed → open*, a flag came or went | of the measurement |
| **Alarm** | it was raised, acknowledged, closed by a person, or over by itself | raised and over: of the measurement that did it. A rule with a duration raises its alarm when that time has passed |
| **Command** | somebody set something, stopped a device or released the stop: who, what, and whether the device confirmed it | when it was given |
| **Automation** | the platform set something by itself, and which strategy did | when it was given |

Automation is left out unless it is asked for: a battery that shaves a peak gets a
new setpoint every half a minute.

The time of a measurement is the one the device or gateway sends with it, or when it
arrived where they send none ([`protocols.md`](protocols.md)). In the same
millisecond a state comes before the alarm about it, and that before a command.

**How a command ended:** *confirmed* – the device was asked afterwards and has it;
*not confirmed* – it did not answer, refused, or has something else; *refused* – the
platform did not send it (not allowed, out of range, emergency stop), with the
reason; *under way*. One that was under way when the server stopped is closed as not
confirmed after five minutes.

## Where states come from

The profile of a device says which of its numbers are states and what they mean
([`profiles.md`](profiles.md#what-the-numbers-mean)). Nothing else is followed: a
power that changes is a measurement, and the charts show it.

Each change is put down twice:

1. **At once**, when a batch of samples is written, by comparing it with the newest
   value: it can be seen within a second or two.
2. **With its quarter of an hour**, by the samples themselves. What came in the wrong
   order, had been waiting in a gateway without a connection, or was lost when the
   server stopped is in its place after that; what was wrong is taken out.

So an event can appear later than its time, among others that were there before.
Whoever copies events to another system should ask for the last half hour again, or
for more where gateways are often away; `id` is different for each event.

In the store for MySQL samples have whole seconds. What is seen at once has its
milliseconds there too; what is only found afterwards has the second.

One state of one device is followed for a thousand changes a day. A contact that
chatters would otherwise fill the record; the last entry says that there was more.

What was before the first measurement after an update to this version is not in the
list: states were not recorded then.

## What is not written down

A setpoint that the device has already, and that the platform writes once more every
few minutes to be sure, has an entry only when the device does not take it. (Before
this version every one of them was recorded; those entries are still there.)

## Whose it is

An event belongs to the organization of its device, and everybody who may see the
device may see it. Commands stay with the organization when the device is deleted
(*device no. 12 (deleted)*); states and alarms are deleted with it. A command that was
given before this version to a device that no longer exists, behind a gateway that no
longer exists either, can be seen by a platform administrator only: nothing says whose
it was. The alarms of the platform itself are for platform administrators.

## How long

| | Kept |
|---|---|
| States, alarms that are over, commands, the record of actions (*Administration → Record*) | `RECORDS_KEEP_DAYS`, 1095 (three years) |
| Plans of batteries, events that other systems have received | 30 days |
| Measurements | [`TELEMETRY_RAW_DAYS`](../.env.example), quarter-hours for good |

An open alarm stays, and so does the last command of every setpoint: a limit that was
set once holds for years. What is old enough is deleted once an hour by one replica
(`api/events/expire.ts`).
