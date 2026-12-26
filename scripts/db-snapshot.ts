// Regenerates db/snapshot/schema.sql — the full CREATE TABLE set a NEW database
// is built from — out of db/schema.ts. Run after every schema change:
//
//   npm run db:snapshot
//   npm run db:snapshot -- --check    # fail if the committed file is out of date
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const FILE = path.join(ROOT, "db/snapshot/schema.sql");
const HEADER = "-- GENERATED from db/schema.ts by `npm run db:snapshot`. Do not edit.\n\n";

const res = spawnSync("npx", ["drizzle-kit", "export", "--config", "drizzle.config.ts"], {
  cwd: ROOT,
  encoding: "utf8",
});
// drizzle-kit prints which schema file it read — with this machine's absolute
// path — ahead of the SQL, on the same stream.
const start = res.stdout?.indexOf("CREATE TABLE") ?? -1;
if (res.status !== 0 || start < 0) {
  console.error(res.stderr || res.stdout || res.error?.message || "drizzle-kit export produced nothing");
  process.exit(1);
}
// `serial` is short for BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE. Next to
// the AUTO_INCREMENT that drizzle adds, MariaDB (the demo image) rejects it, and
// MySQL creates a second index on every primary key.
const sql = res.stdout.slice(start).trim().replaceAll("` serial AUTO_INCREMENT NOT NULL", "` bigint unsigned AUTO_INCREMENT NOT NULL");
const wanted = `${HEADER}${sql}\n`;

if (process.argv.includes("--check")) {
  const have = existsSync(FILE) ? readFileSync(FILE, "utf8") : "";
  if (have !== wanted) {
    console.error("db/snapshot/schema.sql does not match db/schema.ts — run: npm run db:snapshot");
    process.exit(1);
  }
  console.log("schema snapshot is up to date");
} else {
  mkdirSync(path.dirname(FILE), { recursive: true });
  writeFileSync(FILE, wanted);
  console.log(`wrote ${path.relative(ROOT, FILE)}`);
}
