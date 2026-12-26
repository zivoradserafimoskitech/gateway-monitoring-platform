// Seeds the first platform administrator (and the organization it belongs to).
// Idempotent; `npm run db:setup` already does this.
//
//   ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_NAME / ORG_NAME
//   --promote   make an EXISTING account a platform administrator
//
// Without ADMIN_PASSWORD a random one is generated and printed once.
import "dotenv/config";
import { getDb } from "../api/queries/connection";
import { seedAdmin } from "../api/setup/seed";

seedAdmin(getDb(), {
  email: process.env.ADMIN_EMAIL || "admin@enertrek.local",
  name: process.env.ADMIN_NAME || "Administrator",
  password: process.env.ADMIN_PASSWORD || undefined,
  orgName: process.env.ORG_NAME || "Default organization",
  promote: process.argv.includes("--promote"),
}).then(
  (r) => {
    console.log(`${r.email}: ${r.status}`);
    if (r.generatedPassword) console.log(`generated password (shown once): ${r.generatedPassword}`);
    process.exit(0);
  },
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
