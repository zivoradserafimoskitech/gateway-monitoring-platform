// Makes the databases ready for the application, whatever state they are in.
//
//   npm run db:setup                 development
//   node dist/db-setup.js            production image (the compose `migrate` service)
//
//   --dry-run         say what would change, change nothing
//   --no-seed         schema only: no profiles, no administrator
//   --promote-admin   make the existing account ADMIN_EMAIL a platform administrator
//
// Safe to run on every deploy, and from several containers at once.
import "dotenv/config";
import path from "node:path";
import mysql from "mysql2/promise";
import pg from "pg";
import { mysqlOptions } from "../api/lib/mysql-url";
import { getDb } from "../api/queries/connection";
import { hasPlatformAdmin, NO_PLATFORM_ADMIN, seedAdmin, seedProfiles } from "../api/setup/seed";
import { setupMysqlSchema } from "../api/setup/mysql-schema";
import { setupTimescaleSchema } from "../api/setup/timescale-schema";

// dist/db-setup.js and scripts/db-setup.ts both sit one level below the root.
const ROOT = path.resolve(import.meta.dirname, "..");
const flag = (name: string) => process.argv.includes(`--${name}`);
const log = (m: string) => console.log(`[db-setup] ${m}`);

// A database container accepts connections some time after it starts.
const NOT_READY = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|PROTOCOL_CONNECTION_LOST|EHOSTUNREACH|starting up|Connection terminated/;

async function whenReady<T>(what: string, connect: () => Promise<T>): Promise<T> {
  const seconds = Number(process.env.DB_SETUP_WAIT_S ?? 120);
  const deadline = Date.now() + seconds * 1000;
  for (let announced = false; ; announced = true) {
    try {
      return await connect();
    } catch (e) {
      const text = `${(e as { code?: string }).code ?? ""} ${e instanceof Error ? e.message : e}`;
      if (!NOT_READY.test(text)) throw new Error(`${what}: ${text.trim()}`);
      if (Date.now() > deadline) throw new Error(`${what} did not answer within ${seconds} s (${text.trim()})`);
      if (!announced) log(`waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function main() {
  const dryRun = flag("dry-run");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");

  const my = await whenReady("MySQL", () => mysql.createConnection({ ...mysqlOptions(url), connectTimeout: 5000 }));
  try {
    await my.query("SET time_zone = '+00:00'");
    const res = await setupMysqlSchema(my, {
      snapshotFile: path.join(ROOT, "db/snapshot/schema.sql"),
      migrationsDir: path.join(ROOT, "db/migrations"),
      dryRun,
      log,
    });
    if (!dryRun) log(res.applied.length > 0 ? `MySQL schema: ${res.applied.join(", ")}` : "MySQL schema is up to date");
  } finally {
    await my.end();
  }

  const tsUrl = process.env.TIMESCALE_URL;
  if (tsUrl) {
    const client = await whenReady("TimescaleDB", async () => {
      const c = new pg.Client({ connectionString: tsUrl, connectionTimeoutMillis: 5000 });
      try {
        await c.connect();
        return c;
      } catch (e) {
        await c.end().catch(() => undefined);
        throw e;
      }
    });
    try {
      const applied = await setupTimescaleSchema(client, { dir: path.join(ROOT, "db/timescale"), dryRun, log });
      if (!dryRun) log(applied.length > 0 ? `telemetry schema: ${applied.join(", ")}` : "telemetry schema is up to date");
    } finally {
      await client.end();
    }
  } else if ((process.env.TELEMETRY_STORE ?? "").toLowerCase() === "timescale") {
    throw new Error("TELEMETRY_STORE=timescale but TIMESCALE_URL is not set");
  }

  if (dryRun || flag("no-seed")) return;

  const db = getDb();
  const profiles = await seedProfiles(db);
  if (profiles.added.length > 0) log(`device profiles added: ${profiles.added.length}`);
  if (profiles.updated.length > 0) log(`device profiles brought up to date with the library: ${profiles.updated.join(", ")}`);
  if (profiles.toLookAt.length > 0) {
    log(`WARNING: the library has corrected the registers of ${profiles.toLookAt.join(", ")}.`);
    log("Devices may be commanded with these profiles, so they were left as they are. Look at them in Settings, Device profiles.");
  }

  const admin = await seedAdmin(db, {
    email: process.env.ADMIN_EMAIL || "admin@enertrek.local",
    name: process.env.ADMIN_NAME || "Administrator",
    password: process.env.ADMIN_PASSWORD || undefined,
    orgName: process.env.ORG_NAME || "Default organization",
    promote: flag("promote-admin"),
  });
  if (admin.status === "created") {
    log(`created platform administrator ${admin.email}`);
    if (admin.generatedPassword) {
      log("ADMIN_PASSWORD was not set, so one was generated. It is shown only here:");
      log(`    ${admin.generatedPassword}`);
      log("Sign in and change it.");
    }
  } else if (admin.status === "promoted") {
    log(`${admin.email} is now a platform administrator`);
  }
  if (!(await hasPlatformAdmin(db))) log(`WARNING: ${NO_PLATFORM_ADMIN}`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(`[db-setup] FAILED: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  },
);
