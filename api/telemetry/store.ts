import { MySqlTelemetryStore } from "./mysql-store";
import { TimescaleTelemetryStore } from "./timescale-store";
import type { TelemetryStore } from "./types";

export type StoreKind = "mysql" | "timescale";

export const storeKind = (): StoreKind => (process.env.TELEMETRY_STORE || (process.env.TIMESCALE_URL ? "timescale" : "mysql")) as StoreKind;

let store: TelemetryStore | null = null;

export function getTelemetryStore(): TelemetryStore {
  if (store) return store;
  if (storeKind() === "timescale") {
    if (!process.env.TIMESCALE_URL) throw new Error("TIMESCALE_URL is required for the timescale store");
    store = new TimescaleTelemetryStore(process.env.TIMESCALE_URL);
  } else {
    store = new MySqlTelemetryStore();
  }
  console.log(`[telemetry] measurements are kept in ${storeKind() === "timescale" ? "TimescaleDB" : "MySQL"}`);
  return store;
}
