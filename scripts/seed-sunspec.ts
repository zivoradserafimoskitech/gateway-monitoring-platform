// Seeds the SunSpec profile pack (db/sunspec-profiles.ts). `npm run db:setup`
// already does this; the script stays for validating the definitions without a
// database and for refreshing rows after the pack changed.
//
//   npx tsx scripts/seed-sunspec.ts --dry-run   # validate in-memory, NO DB
//   npx tsx scripts/seed-sunspec.ts             # insert missing profiles
//   npx tsx scripts/seed-sunspec.ts --refresh   # also UPDATE existing rows
import "dotenv/config";
import { SUNSPEC_PROFILES, validateProfiles } from "../db/sunspec-profiles";

async function main() {
  const { bad, errors } = validateProfiles(SUNSPEC_PROFILES);
  for (const e of errors) console.log(e);
  if (process.argv.includes("--dry-run")) {
    for (const p of SUNSPEC_PROFILES) {
      const at = p.registerMap.map((d) => d.address);
      console.log(`ok ${p.model}: ${p.registerMap.length} registers, PDU span ${Math.min(...at)}..${Math.max(...at)}`);
    }
    console.log(`dry-run: validated ${SUNSPEC_PROFILES.length} profiles, ${bad} bad register defs (no DB touched)`);
  }
  if (bad > 0) process.exit(1);
  if (process.argv.includes("--dry-run")) return;

  const { getDb } = await import("../api/queries/connection");
  const { seedProfiles } = await import("../api/setup/seed");
  const r = await seedProfiles(getDb(), { profiles: SUNSPEC_PROFILES, refresh: process.argv.includes("--refresh") });
  console.log(`sunspec profiles: ${r.inserted} inserted, ${r.untouched} already present, ${r.refreshed} refreshed`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
