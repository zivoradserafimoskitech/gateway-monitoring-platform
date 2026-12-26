// Applies the MySQL schema only: a full snapshot to an empty database, pending
// db/migrations/*.sql to an existing one. `npm run db:setup` does this and also
// the telemetry schema and the seeds; this is the narrow tool for a deploy that
// wants the steps separate.
//
//   npx tsx scripts/apply-migrations.ts           # apply pending
//   npx tsx scripts/apply-migrations.ts --dry-run # list pending, change nothing
import "dotenv/config";
import path from "node:path";
import mysql from "mysql2/promise";
import { mysqlOptions } from "../api/lib/mysql-url";
import { setupMysqlSchema } from "../api/setup/mysql-schema";

const ROOT = path.resolve(import.meta.dirname, "..");

async function main() {
  const uri = process.env.DATABASE_URL;
  if (!uri) throw new Error("DATABASE_URL is not set");
  const c = await mysql.createConnection(mysqlOptions(uri));
  try {
    await c.query("SET time_zone = '+00:00'");
    const dryRun = process.argv.includes("--dry-run");
    const r = await setupMysqlSchema(c, {
      snapshotFile: path.join(ROOT, "db/snapshot/schema.sql"),
      migrationsDir: path.join(ROOT, "db/migrations"),
      dryRun,
    });
    if (!dryRun) console.log(`done — ${r.applied.length} applied`);
  } finally {
    await c.end();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
