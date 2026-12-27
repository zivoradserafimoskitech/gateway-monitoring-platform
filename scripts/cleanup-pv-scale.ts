// Removes the scale PV fleet provisioned by provision-pv-scale.ts: all directly
// polled "SCL %" devices and all "SCL %" alarm rules, with everything stored
// about them. Original demo devices untouched.
// Run: npx tsx scripts/cleanup-pv-scale.ts
import "dotenv/config";
import { like } from "drizzle-orm";
import { meters } from "../db/schema";
import { assertDestructiveOk } from "./lib/db-guard";
import { clearFleet } from "./lib/demo-fleet";

async function main() {
  assertDestructiveOk("cleanup-pv-scale");
  const removed = await clearFleet(like(meters.name, "SCL %"), "SCL %");
  console.log(`cleanup-pv-scale: removed ${removed.devices} SCL devices, ${removed.rules} SCL rules (+telemetry/alarms)`);
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
