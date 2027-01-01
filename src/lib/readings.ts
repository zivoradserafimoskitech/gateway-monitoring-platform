import type { Outputs } from "@/providers/trpc";

type Reading = Outputs["meters"]["readings"][number];

/** A value that is older than the newest of its device by more than this did
 *  not come with the others: it is no longer how things are. */
const OLD_MS = 15 * 60_000;

export const isOld = (reading: Reading, key: string): boolean => (reading.ts?.getTime() ?? 0) - reading.times[key] > OLD_MS;

/** What a device says now: nothing when it is silent. */
export const valueNow = (device: { status: string }, reading: Reading | undefined, key: string): number | null =>
  device.status !== "online" || reading?.values[key] === undefined || isOld(reading, key) ? null : reading.values[key];
