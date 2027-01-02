# Alarms and messages

What raises an alarm, who is told about it, and when it is over. The code is in
`api/alarms/`, one file for each part.

## What raises one

| Source | Raised | Over |
|---|---|---|
| **A rule** (`rules.ts`) | a measurement has been above or below the limit for the time the rule gives (0 = at once) | it is back within the limit |
| **A rule "does not change"** | the device goes on reporting, and the value has stood still for that long | it moves |
| **A fault that a device reports itself** (`faults.ts`) | its state, or a flag of it, is one that its profile marks as a fault | it reports another one |
| **A device or gateway that went silent** (`offline.ts`) | nothing for two and a half reporting intervals, two minutes at least | it reports again |
| **Control** (`system.ts`) | a battery or inverter does not take what the energy management sets; the grid connection stays over its limit | it does |
| **The platform itself** | no replica receives anything from the broker; none of the directly connected devices answers; background work did not start | it works again |

Behind a gateway that went silent nothing is known about the devices, so there
is one alarm, about the gateway. The time a device has been silent counts from
when the platform could hear it: a restart does not report everything as gone.

Which numbers of a device are faults, and how serious, is in its profile
([`profiles.md`](profiles.md#what-the-numbers-mean)); the library has them for most
inverters and batteries. No rule is needed for that: one about `faultCode` raises a
second alarm for the same thing. Each fault has an alarm of its own.

A rule belongs to an organization and holds for its devices only. The rules that
belong to nobody hold for everybody, and only a platform administrator changes
them. Every new organization gets rules for voltage (all three phases) and
frequency; they are where to start, not the last word.

An alarm is raised once for each time the condition is met. One that a person
has closed stays closed while the value stays where it is, and is raised again
only after the condition has been over and has come back. Switching off or
deleting a rule closes its alarms.

## Who is told

**Channels** (Settings → Notifications) say where messages go: an email address,
a Telegram chat, or a web address that takes JSON. Each has its language, and
*Send a test* shows whether it works. A channel is told either

- **at once**, or
- **if nobody reacts**: about an alarm that is still not acknowledged after
  `ALARM_ESCALATE_MIN` minutes (15).

**On duty** narrows this to hours: a channel with shifts is told only during
them. While no shift of an organization covers the present hour, all of its
channels are told, so that an alarm at night is not lost because of a gap in the
plan. The page shows such a gap. A shift that ends earlier than it begins goes on
past midnight and belongs to the day it begins on.

Whoever was told that an alarm has been raised is also told when it is over, or
that a person closed it, on duty or not.

Several alarms at once arrive as one message (email and Telegram; a web address
gets one alarm at a time). What a channel does not take is tried again for two
hours, and *Messages sent* shows every message and why it did not arrive. An
address that is refused for good, such as a mailbox that does not exist, is not
tried again.

## When nobody is told

- **Planned work**: a site, or all of them, for a while.
- **Silenced alarms**: one device, rule or site, with a reason.

Both hold only for the organization they belong to. The alarms are raised all the
same and stay on record with the reason. What is still wrong when the silence
ends is told then, within a minute. Ending one early keeps the record; one that
has not begun is simply taken back.

## For another system

A channel is there to tell a person. For a program use a **subscription**
(Administration → Other systems): signed, tried again for about four hours, and
with an event for each step of an alarm. See
[`api-v1.md`](api-v1.md#outbound-webhooks-915).

## On several replicas

Every replica runs all of this. Which one does what is decided in the database:

- an alarm that is open has a unique key, so the second replica that notices the
  same condition changes nothing;
- telling about an alarm and writing down the messages is one transaction, and
  only one replica wins it;
- every message is claimed before it is sent. A claim that nobody finishes runs
  out after two minutes and the message is sent again, so after a crash one may
  arrive twice, and none is lost.

`/metrics` has `enertrek_outbox_waiting{queue="alarm-messages"}` and
`enertrek_outbox_failed_last_day{queue="alarm-messages"}`; the first growing, or
the second above zero, means that people are not being told.
