// Dev helper: every measurement, every change of a state and every alarm goes;
// gateways, devices and rules stay. Stop the application first: it holds the last minutes in memory.
import "dotenv/config";
import { assertDestructiveOk } from "./lib/db-guard";
import { getDb } from "../api/queries/connection";
import { getTelemetryStore } from "../api/telemetry";
import { alarmBreachState, alarmNotifications, alarms, deviceFaults, meters, stateChanges } from "../db/schema";

async function main() {
  assertDestructiveOk("clear-telemetry");
  const db = getDb();
  const ids = (await db.select({ id: meters.id }).from(meters)).map((m) => m.id);
  const { raw, rollups } = await getTelemetryStore().deleteMeterData(ids);
  await db.delete(alarmNotifications);
  await db.delete(alarmBreachState);
  await db.delete(deviceFaults);
  await db.delete(stateChanges);
  await db.delete(alarms);
  console.log(`deleted ${raw} samples and ${rollups} summaries of ${ids.length} devices, and every alarm`);
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
