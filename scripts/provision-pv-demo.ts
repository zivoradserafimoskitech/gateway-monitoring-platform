// Provisions the demo PV plant: direct-TCP devices matching the standalone
// device-simulator daemon (port 5021, --inverters 6 --bess 2) and removes
// e2e-test artifacts (rules/alarms) for a clean demo state.
// Run: npx tsx scripts/provision-pv-demo.ts
import "dotenv/config";
import { and, eq } from "drizzle-orm";
import { meters } from "../db/schema";
import { DEVICE_PROFILE_LIBRARY } from "../db/device-profile-library";
import { addDirectDevice, clearFleet, demoOrg } from "./lib/demo-fleet";

const PORT = 5021;
const HOST = "127.0.0.1";

// Must mirror the simulator daemon log: pool order = library order.
const DEMO: Array<{ unitId: number; model: string }> = [
  { unitId: 1, model: "huawei-sun2000" },
  { unitId: 2, model: "sungrow-sg-sh" },
  { unitId: 3, model: "sma-sunspec" },
  { unitId: 4, model: "fronius-sunspec" },
  { unitId: 5, model: "solaredge-sunspec" },
  { unitId: 6, model: "growatt-mod-mid" },
  { unitId: 7, model: "victron-gx" },
  { unitId: 8, model: "pylontech-bess" },
];

async function main() {
  // Previous demo/e2e devices of this simulator, and the rules of the checks.
  const cleaned = await clearFleet(and(eq(meters.host, HOST), eq(meters.port, PORT))!, "E2E %");
  const orgId = await demoOrg();
  const meta = new Map(DEVICE_PROFILE_LIBRARY.map((p) => [p.model, p]));
  for (const d of DEMO) {
    const p = meta.get(d.model);
    if (!p) throw new Error(`profile ${d.model} missing`);
    await addDirectDevice(orgId, {
      name: `${p.brand} ${p.deviceType === "inverter" ? "INV" : "BESS"}-${d.unitId}`,
      model: p.model,
      deviceType: p.deviceType,
      brand: p.brand,
      host: HOST,
      port: PORT,
      unitId: d.unitId,
      pollIntervalSec: 10,
    });
  }
  console.log(`demo PV plant provisioned: ${DEMO.length} devices on ${HOST}:${PORT} (e2e artifacts cleaned: ${cleaned.rules} rules)`);
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
