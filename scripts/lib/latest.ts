// What each device reported last, for the scripts that check a running system.
import { getDb } from "../../api/queries/connection";
import { newestReadings } from "../../api/telemetry/measured";
import { meters } from "../../db/schema";

export interface Latest {
  /** When the newest of them came. */
  at: number;
  values: Record<string, number>;
}

/** Of these devices, or of all. Those that have said nothing yet are left out. */
export async function latestOf(ids?: number[]): Promise<Map<number, Latest>> {
  ids ??= (await getDb().select({ id: meters.id }).from(meters)).map((m) => m.id);
  return new Map(
    [...(await newestReadings(ids))].map(([id, readings]) => {
      const all = Object.entries(readings);
      return [id, { at: Math.max(...all.map(([, r]) => r.at)), values: Object.fromEntries(all.map(([key, r]) => [key, r.value])) }];
    }),
  );
}

/** The values of one device; empty when it has said nothing yet. */
export const valuesOf = async (id: number): Promise<Record<string, number>> => (await latestOf([id])).get(id)?.values ?? {};
