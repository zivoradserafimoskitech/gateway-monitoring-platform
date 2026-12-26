// Used by scripts/db-snapshot.ts to print the full schema as SQL. It needs no
// database. Migrations are written by hand (db/migrations/README.md): drizzle's
// own journal stops at 0013, so `drizzle-kit generate/migrate/push` must not be
// used against a real database here.
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  schema: "./db/schema.ts",
  dialect: "mysql",
});
