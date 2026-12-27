// Provisions the ESMU demo fleet into the DB: 1 stack object (unit 1) + 2 string
// objects (units 2, 3) against the ESMU simulator on port 5022. Idempotent:
// removes prior "ESMU%" rows (incl. ESMU-T e2e rows + their rules/alarms) first.
// Run: npx tsx scripts/provision-esmu-demo.ts
import "dotenv/config";
import { like } from "drizzle-orm";
import { meters } from "../db/schema";
import { addDirectDevice, clearFleet, demoOrg } from "./lib/demo-fleet";

const HOST = "127.0.0.1";
const PORT = 5022;

async function main() {
  await clearFleet(like(meters.name, "ESMU%"), "ESMU%");
  const orgId = await demoOrg();
  const demo = [
    { unitId: 1, model: "esmu-bams-stack", name: "ESMU Stack-1 (BAMS)" },
    { unitId: 2, model: "esmu-bams-string", name: "ESMU String-1 (ESBCM)" },
    { unitId: 3, model: "esmu-bams-string", name: "ESMU String-2 (ESBCM)" },
  ];
  for (const d of demo) {
    await addDirectDevice(orgId, { ...d, deviceType: "bess", brand: "ESMU", host: HOST, port: PORT, pollIntervalSec: 15 });
  }
  console.log(`ESMU demo provisioned: 1 stack + 2 strings on ${HOST}:${PORT} (units 1-3)`);
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
