// Provisions the scale PV fleet into the DB, mirroring the multi-plant
// simulator's layout file (/tmp/pv-scale-layout.json):
//   30 plants × 3 inverters + 20 BESS = 110 direct-TCP devices, prefix "SCL ".
// Also creates one low-SOC alarm rule per scale BESS (S5) — prefix "SCL ".
// Idempotent: existing "SCL %" devices/rules/alarms are removed first.
// Run: npx tsx scripts/provision-pv-scale.ts [layoutPath]
import "dotenv/config";
import { readFileSync } from "node:fs";
import { like } from "drizzle-orm";
import { getDb } from "../api/queries/connection";
import { alarmRules, meters } from "../db/schema";
import { DEVICE_PROFILE_LIBRARY } from "../db/device-profile-library";
import { addDirectDevice, clearFleet, demoOrg } from "./lib/demo-fleet";

const HOST = "127.0.0.1";
const LAYOUT = process.argv[2] ?? "/tmp/pv-scale-layout.json";

interface LayoutUnit { unitId: number; model: string; deviceType: string }
interface LayoutPlant { port: number; units: LayoutUnit[] }

async function main() {
  const layout = JSON.parse(readFileSync(LAYOUT, "utf8")) as LayoutPlant[];
  await clearFleet(like(meters.name, "SCL %"), "SCL %");
  const orgId = await demoOrg();

  const meta = new Map(DEVICE_PROFILE_LIBRARY.map((p) => [p.model, p]));
  let inv = 0;
  const bessMeterIds: number[] = [];
  for (const plant of layout) {
    for (const u of plant.units) {
      const p = meta.get(u.model);
      if (!p) throw new Error(`profile ${u.model} missing`);
      const id = await addDirectDevice(orgId, {
        name: `SCL P${plant.port} ${p.brand} ${u.deviceType === "inverter" ? "INV" : "BESS"}-${u.unitId}`,
        model: p.model,
        deviceType: p.deviceType,
        brand: p.brand,
        host: HOST,
        port: plant.port,
        unitId: u.unitId,
        pollIntervalSec: 15,
      });
      if (u.deviceType === "inverter") inv++;
      else bessMeterIds.push(id);
    }
  }

  // S5: one low-SOC rule per scale BESS (fires for SOC < 70)
  for (const id of bessMeterIds) {
    await getDb().insert(alarmRules).values({
      name: `SCL low SOC (meter ${id})`,
      metric: "socPercent",
      operator: "lt",
      threshold: 70,
      severity: "warning",
      meterId: id,
      orgId,
    });
  }

  console.log(`scale fleet provisioned: ${inv} inverters + ${bessMeterIds.length} BESS across ${layout.length} plants; ${bessMeterIds.length} SOC rules`);
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
