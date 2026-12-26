// Seeds every built-in device profile. INSERT-ONLY per model by default:
// profiles are user-editable configuration, so existing rows are never
// overwritten. `npm run db:setup` already does this.
//
//   npx tsx scripts/seed-profiles.ts
//   npx tsx scripts/seed-profiles.ts --refresh   # also UPDATE existing rows from
//                                                # the library (discards UI edits)
import "dotenv/config";
import { getDb } from "../api/queries/connection";
import { seedProfiles } from "../api/setup/seed";

seedProfiles(getDb(), { refresh: process.argv.includes("--refresh") }).then(
  (r) => {
    console.log(`profiles: ${r.inserted} inserted, ${r.untouched} already present, ${r.refreshed} refreshed`);
    process.exit(0);
  },
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
