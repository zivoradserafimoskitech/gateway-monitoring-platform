// Remove the load-test fleet (UIDs 170XXXXXXXXXXXX / 860XXXXXXXXXXXX) with
// everything stored about it.
import "dotenv/config";
import { inArray, like, or } from "drizzle-orm";
import { forgetDevices, forgetGateways } from "../api/orgs/removal";
import { getDb } from "../api/queries/connection";
import { gateways, meters } from "../db/schema";
import { assertDestructiveOk } from "./lib/db-guard";

async function main() {
  assertDestructiveOk("cleanup-scale");
  const db = getDb();
  const fleet = await db
    .select({ id: gateways.id, uid: gateways.uid })
    .from(gateways)
    .where(or(like(gateways.uid, "170%"), like(gateways.uid, "860%")));
  let devices = 0;
  for (let i = 0; i < fleet.length; i += 100) {
    const some = fleet.slice(i, i + 100);
    const ids = (await db.select({ id: meters.id }).from(meters).where(inArray(meters.gatewayId, some.map((g) => g.id)))).map((m) => m.id);
    await forgetDevices(ids);
    await forgetGateways(some);
    devices += ids.length;
  }
  console.log(`removed ${fleet.length} gateways with ${devices} devices`);
  process.exit(0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
