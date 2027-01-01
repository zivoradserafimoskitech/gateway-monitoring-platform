// The step that prepares the databases before the app starts.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import mysql from "mysql2/promise";
import type { Connection, RowDataPacket } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPrivateDbHost, mysqlOptions } from "../api/lib/mysql-url";
import {
  classify,
  pendingMigrations,
  readMigrations,
  setupMysqlSchema,
  snapshotColumns,
  SNAPSHOT_MARKER,
} from "../api/setup/mysql-schema";
import { baseline } from "../api/setup/timescale-schema";
import { splitMysql, splitPostgres } from "../api/setup/statements";

const SNAPSHOT = "db/snapshot/schema.sql";
const MIGRATIONS = "db/migrations";
const snapshot = readFileSync(SNAPSHOT, "utf8");

describe("splitting .sql files", () => {
  it("keeps a statement whose line ends with drizzle's breakpoint marker", () => {
    // The bug this replaces: `sed '/--> statement-breakpoint/d'` removed the
    // CREATE INDEX together with the marker written on the same line.
    const sql = "CREATE TABLE `a` (\n\t`id` int\n);\n--> statement-breakpoint\nCREATE INDEX `i` ON `a` (`id`);--> statement-breakpoint\nCREATE INDEX `j` ON `a` (`id`);";
    expect(splitMysql(sql)).toEqual([
      "CREATE TABLE `a` (\n\t`id` int\n)",
      "CREATE INDEX `i` ON `a` (`id`)",
      "CREATE INDEX `j` ON `a` (`id`)",
    ]);
  });

  it("does not cut a MySQL statement at a semicolon inside a string", () => {
    expect(splitMysql("UPDATE t SET a = 'x; y'\n  WHERE id = 1;\nSELECT 1;")).toEqual([
      "UPDATE t SET a = 'x; y'\n  WHERE id = 1",
      "SELECT 1",
    ]);
  });

  it("ignores commented-out Postgres statements and trailing comments", () => {
    expect(splitPostgres("-- drop table x;\nselect 1; -- not; a statement\nselect 2;")).toEqual(["select 1", "select 2"]);
  });

  it("splits every shipped file into statements that start with a verb", () => {
    const verb = /^(ALTER|CREATE|UPDATE|INSERT|DELETE|DROP|SELECT|CALL|GRANT|DO|COMMENT)\b/i;
    for (const s of splitMysql(snapshot)) expect(s).toMatch(verb);
    for (const m of readMigrations(MIGRATIONS)) {
      const parts = splitMysql(m.body);
      expect(parts.length, m.file).toBeGreaterThan(0);
      for (const s of parts) expect(s, m.file).toMatch(verb);
    }
    for (const f of readdirSync("db/timescale")) {
      for (const s of splitPostgres(readFileSync(`db/timescale/${f}`, "utf8"))) expect(s, f).toMatch(verb);
    }
  });
});

describe("the committed schema snapshot", () => {
  it("matches db/schema.ts (otherwise: npm run db:snapshot)", () => {
    const r = spawnSync("npx", ["tsx", "scripts/db-snapshot.ts", "--check"], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  }, 30_000);

  it("creates the telemetry index every time-range read depends on", () => {
    expect(splitMysql(snapshot).filter((s) => /^CREATE (UNIQUE )?INDEX/.test(s)).length).toBeGreaterThan(50);
    expect(snapshot).toMatch(/ON `telemetry` \(`meter_id`,`ts`\)/);
  });
});

describe("recognising a database", () => {
  it("tells empty, ours, interrupted and somebody else's apart", () => {
    expect(classify([], [])).toBe("empty");
    expect(classify(["schema_migrations"], [])).toBe("empty");
    expect(classify(["users", "gateways", "meters", "sites"], [])).toBe("ours");
    expect(classify(["users", "gateways"], [SNAPSHOT_MARKER])).toBe("interrupted");
    expect(classify(["users", "posts", "comments"], [])).toBe("foreign");
  });

  it("refuses an applied migration whose contents changed", () => {
    const f = { file: "0099_x.sql", body: "SELECT 1;", checksum: "a".repeat(64) };
    expect(pendingMigrations([f], new Map())).toEqual([f]);
    expect(pendingMigrations([f], new Map([[f.file, f.checksum]]))).toEqual([]);
    expect(() => pendingMigrations([f], new Map([[f.file, "b".repeat(64)]]))).toThrow(/contents changed/);
  });

  it("never re-runs a Timescale file that would drop the hourly history", () => {
    const files = ["001_init.sql", "002_hourly_energy_rollup.sql", "003_hourly_chart_columns.sql", "004_next.sql"];
    expect(baseline(files, { hasTelemetry: false, energyViewColumns: [] })).toEqual([]);
    expect(baseline(files, { hasTelemetry: true, energyViewColumns: [] })).toEqual(files.slice(0, 1));
    expect(baseline(files, { hasTelemetry: true, energyViewColumns: ["meter_id"] })).toEqual(files.slice(0, 2));
    expect(baseline(files, { hasTelemetry: true, energyViewColumns: ["meter_id", "avg_battery_power_kw"] })).toEqual(files.slice(0, 3));
  });
});

describe("connecting to MySQL without TLS", () => {
  it("fetches the server key only where nobody can sit in between", () => {
    for (const h of ["localhost", "127.0.0.1", "[::1]", "mysql", "db_1"]) expect(isPrivateDbHost(h), h).toBe(true);
    for (const h of ["10.0.0.5", "db.example.com", "192.168.1.9"]) expect(isPrivateDbHost(h), h).toBe(false);
    expect(mysqlOptions("mysql://u:p@mysql:3306/app").allowPublicKeyRetrieval).toBe(true);
    expect(mysqlOptions("mysql://u:p@db.example.com:3306/app").allowPublicKeyRetrieval).toBeUndefined();
    // What the operator wrote in the URL wins.
    expect(mysqlOptions("mysql://u:p@mysql/app?allowPublicKeyRetrieval=false").allowPublicKeyRetrieval).toBeUndefined();
    expect(mysqlOptions('mysql://u:p@mysql/app?ssl={"rejectUnauthorized":true}').allowPublicKeyRetrieval).toBeUndefined();
  });
});

// ─── Against a real server ───────────────────────────────────────────────────
const URL_ = process.env.MYSQL_TEST_URL;
if (!URL_ && process.env.MYSQL_REQUIRED) {
  throw new Error("MYSQL_REQUIRED is set but MYSQL_TEST_URL is empty — no database to test against");
}

describe.skipIf(!URL_)("setting up a real MySQL server", () => {
  let root: Connection;
  const made: string[] = [];
  const quiet = { snapshotFile: SNAPSHOT, migrationsDir: MIGRATIONS, log: () => undefined };

  async function database(tag: string): Promise<Connection> {
    const name = `setup_${tag}_${process.pid}`;
    await root.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await root.query(`CREATE DATABASE \`${name}\``);
    made.push(name);
    const u = new URL(URL_!);
    u.pathname = `/${name}`;
    return mysql.createConnection(mysqlOptions(u.toString()));
  }
  const count = async (c: Connection, what: string) =>
    Number(((await c.query<RowDataPacket[]>(what))[0][0] as { n: number }).n);
  const indexes = (c: Connection) =>
    count(c, "select count(distinct table_name, index_name) as n from information_schema.statistics where table_schema = database() and index_name <> 'PRIMARY'");

  /** An installation as it was before this migration; `goOn` runs it and the later ones. */
  async function databaseBefore(migration: string, tag: string): Promise<{ c: Connection; goOn: () => Promise<void> }> {
    const c = await database(tag);
    for (const s of splitMysql(readFileSync("tests/fixtures/schema-0013.sql", "utf8"))) await c.query(s);
    const all = readMigrations(MIGRATIONS);
    const at = all.findIndex((f) => f.file.startsWith(migration));
    const run = async (files: typeof all) => {
      for (const f of files) for (const s of splitMysql(f.body)) await c.query(s);
    };
    await run(all.slice(0, at));
    return { c, goOn: () => run(all.slice(at)) };
  }

  beforeAll(async () => {
    root = await mysql.createConnection(mysqlOptions(URL_!));
  });
  afterAll(async () => {
    for (const name of made) await root.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await root.end();
  });

  it("builds an empty database completely, and a second run changes nothing", async () => {
    const c = await database("empty");
    const first = await setupMysqlSchema(c, quiet);
    expect(first).toEqual({ state: "empty", applied: ["full schema"] });
    expect(await count(c, "select count(*) as n from information_schema.tables where table_schema = database()")).toBe(
      snapshotColumns(snapshot).size + 1,
    );
    expect(await indexes(c)).toBeGreaterThanOrEqual(splitMysql(snapshot).filter((s) => /INDEX/.test(s) && /^CREATE/.test(s)).length);
    expect(await count(c, "select count(*) as n from schema_migrations")).toBe(readMigrations(MIGRATIONS).length);
    expect(await setupMysqlSchema(c, quiet)).toEqual({ state: "ours", applied: [] });
    await c.end();
  }, 60_000);

  it("finishes a schema creation that was interrupted halfway", async () => {
    const c = await database("cut");
    await c.query("CREATE TABLE schema_migrations (filename varchar(255) NOT NULL PRIMARY KEY, checksum char(64) NOT NULL, applied_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    await c.query("INSERT INTO schema_migrations (filename, checksum) VALUES (?, ?)", [SNAPSHOT_MARKER, "x"]);
    for (const s of splitMysql(snapshot).slice(0, 25)) await c.query(s);
    const r = await setupMysqlSchema(c, quiet);
    expect(r.state).toBe("interrupted");
    expect(await count(c, `select count(*) as n from schema_migrations where filename = '${SNAPSHOT_MARKER}'`)).toBe(0);
    expect((await setupMysqlSchema(c, quiet)).applied).toEqual([]);
    await c.end();
  }, 60_000);

  it("does not touch a database that belongs to something else", async () => {
    const c = await database("foreign");
    await c.query("CREATE TABLE wp_posts (id int)");
    await expect(setupMysqlSchema(c, quiet)).rejects.toThrow(/none of them are this platform's/);
    expect(await count(c, "select count(*) as n from information_schema.tables where table_schema = database()")).toBe(1);
    await c.end();
  });

  it("notices a column the code needs and the database lost", async () => {
    const c = await database("drift");
    await setupMysqlSchema(c, quiet);
    await c.query("ALTER TABLE meters DROP COLUMN control_lock_reason");
    await expect(setupMysqlSchema(c, quiet)).rejects.toThrow(/meters\.control_lock_reason/);
    await c.end();
  }, 60_000);

  it("0046 gives every account its role, its password back to itself, and every organisation its own direct gateway", async () => {
    const { c, goOn } = await databaseBefore("0046", "accounts");
    await c.query("INSERT INTO orgs (id, name) VALUES (11, 'A'), (12, 'B')");
    const user = (id: number, role: string, org: number | null) =>
      c.query("INSERT INTO users (id, email, name, password_hash, role, org_id) VALUES (?, ?, 'x', 'x', ?, ?)", [id, `${id}@x.test`, role, org]);
    await user(21, "operator", 11);
    await user(22, "admin", 11); // promoted on the Users screen, which left the membership as it was
    await user(23, "viewer", 12); // from before there were memberships
    await user(24, "viewer", null);
    await c.query("INSERT INTO org_memberships (user_id, org_id, role) VALUES (21, 11, 'operator'), (22, 11, 'viewer'), (21, 12, 'viewer')");
    await c.query(
      "INSERT INTO audit_log (user_id, email, `procedure`, summary, org_id) VALUES (21, '21@x.test', 'auth.changePassword', ?, 11), (21, '21@x.test', 'auth.changePassword', ?, 11), (22, '22@x.test', 'control.execute', '{}', 11)",
      ['{"current":"Old-One","next":"New-One"}', 'FAILED(FORBIDDEN): {"current":"Old-Two","next":"New-Two"}'],
    );
    await c.query("INSERT INTO gateways (id, uid, name, model, transport, topic_prefix, org_id) VALUES (31, 'direct-tcp', 'Direct', 'TCP', 'tcp', '-', 11), (32, 'g30', 'G30', 'G30', 'json', 'x', 11)");
    for (const [id, gateway, org, address] of [[41, 31, 11, 1], [42, 31, 12, 2], [43, 31, null, 3], [44, 32, 11, 1]]) {
      await c.query("INSERT INTO meters (id, gateway_id, name, model, modbus_address, org_id) VALUES (?, ?, 'm', 'X', ?, ?)", [id, gateway, address, org]);
      await c.query("INSERT INTO alarms (meter_id, gateway_id, metric, value, message, severity) VALUES (?, ?, 'socPercent', 1, 'm', 'info')", [id, gateway]);
      await c.query("INSERT INTO commands (gateway_id, meter_id, kind, payload_hex, topic) VALUES (?, ?, 'control', '-', '-')", [gateway, id]);
    }

    await goOn();

    const rows = async (sql: string) => (await c.query<RowDataPacket[]>(sql))[0].map((r) => Object.values(r));
    expect(await rows("SELECT user_id, org_id, role FROM org_memberships ORDER BY user_id, org_id")).toEqual([
      [21, 11, "engineer"],
      [21, 12, "viewer"],
      [22, 11, "admin"],
      [23, 12, "viewer"],
    ]);
    expect(await rows("SELECT id, role FROM users ORDER BY id")).toEqual([[21, "operator"], [22, "admin"], [23, "viewer"], [24, "viewer"]]);
    expect(await rows("SELECT summary FROM audit_log ORDER BY id")).toEqual([["password changed"], ["FAILED"], ["{}"]]);
    expect(await rows("SELECT id FROM users WHERE must_change_password ORDER BY id")).toEqual([[21]]);
    expect(await rows("SELECT m.id, g.uid, g.org_id FROM meters m JOIN gateways g ON g.id = m.gateway_id ORDER BY m.id")).toEqual([
      [41, "direct-tcp-11", 11],
      [42, "direct-tcp-12", 12],
      [43, "direct-tcp", null], // nobody's yet: it stays where a platform administrator finds it
      [44, "g30", 11],
    ]);
    for (const table of ["alarms", "commands"]) {
      expect(await rows(`SELECT x.meter_id FROM ${table} x JOIN meters m ON m.id = x.meter_id WHERE x.gateway_id <> m.gateway_id`)).toEqual([]);
    }
    await c.end();
  }, 60_000);

  it("0048 takes the hours of the past along, and knows the grid meter and the parts of a battery", async () => {
    const { c, goOn } = await databaseBefore("0048", "hours");
    await c.query("INSERT INTO sites (id, name) VALUES (51, 'with a limit'), (52, 'without')");
    await c.query("INSERT INTO gateways (id, uid, name, model, transport, topic_prefix) VALUES (71, 'direct-tcp', 'Direct', 'TCP', 'tcp', '-'), (72, 'g30', 'G30', 'G30', 'json', 'x')");
    const device = (id: number, gateway: number, model: string, host: string | null) =>
      c.query("INSERT INTO meters (id, gateway_id, name, model, modbus_address, host, port) VALUES (?, ?, 'm', ?, ?, ?, ?)", [id, gateway, model, id, host, host && 502]);
    await device(61, 72, "PEM3000", null);
    await device(62, 71, "esmu-bams-stack", "10.0.0.5");
    await device(63, 71, "esmu-bams-string", "10.0.0.5");
    await device(64, 71, "esmu-bams-string", "10.0.0.6"); // behind another address: of another battery
    await c.query("INSERT INTO grid_limits (site_id, pcc_meter_id, max_export_kw) VALUES (51, 61, 10)");
    const hour = (meterId: number, at: string, values: Record<string, number>) => {
      const all: Record<string, unknown> = { meter_id: meterId, hour_start: at, samples: 60, ...values };
      return c.query(`INSERT INTO telemetry_hourly (${Object.keys(all).join(", ")}) VALUES (${Object.keys(all).map(() => "?").join(", ")})`, Object.values(all));
    };
    await hour(61, "2026-03-29 00:00:00", {
      avg_power_kw: 12.5, max_power_kw: 20, max_demand_kw: 18, demand_samples: 60, avg_power_factor: 0.97, avg_voltage_l1: 230.1,
      energy_import_first: 1000.25, energy_import_last: 1012.75, energy_export_first: 3, energy_export_last: 3,
    });
    await hour(61, "2026-03-29 01:00:00", { avg_power_kw: 1, max_power_kw: 2, max_demand_kw: 2, demand_samples: 0 });
    await hour(62, "2026-03-29 00:00:00", { samples: 7, avg_battery_power_kw: -30.5 });

    await goOn();

    const rows = async (sql: string) =>
      (await c.query<RowDataPacket[]>(sql))[0].map((r) => Object.values(r).map((v) => (typeof v === "string" && v.startsWith("{") ? (JSON.parse(v) as unknown) : v)));
    const summaries = () => rows("SELECT meter_id, unix_timestamp(start_at) * 1000, minutes, samples, counters, stats FROM telemetry_summaries ORDER BY meter_id, start_at");
    await c.query("SET time_zone = '+00:00'");
    const at = Date.parse("2026-03-29T00:00:00Z");
    const taken = [
      [61, at, 60, 60, { energyImportKwh: [[0, 1000.25], [3599, 1012.75]], energyExportKwh: [[0, 3], [3599, 3]] },
        { activePowerKw: [12.5, null, 20], demandKw: [18, null, 18], powerFactor: [0.97, null, null], voltageL1: [230.1, null, null] }],
      [61, at + 3_600_000, 60, 60, {}, { activePowerKw: [1, null, 2] }],
      [62, at, 60, 7, {}, { batteryPowerKw: [-30.5, null, null] }],
    ];
    expect(await summaries()).toEqual(taken);
    expect(await rows("SELECT id, grid_meter_id FROM sites ORDER BY id")).toEqual([[51, 61], [52, null]]);
    expect(await rows("SELECT id, part_of_id FROM meters ORDER BY id")).toEqual([[61, null], [62, null], [63, 62], [64, null]]);

    // Broken off before it was noted as done, it runs again.
    await c.query("CREATE TABLE schema_migrations (filename varchar(255) NOT NULL PRIMARY KEY, checksum char(64) NOT NULL, applied_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    for (const f of readMigrations(MIGRATIONS)) if (f.file < "0048") await c.query("INSERT INTO schema_migrations (filename, checksum) VALUES (?, ?)", [f.file, f.checksum]);
    expect((await setupMysqlSchema(c, quiet)).applied[0]).toMatch(/^0048/);
    expect(await summaries()).toEqual(taken);
    await c.end();
  }, 60_000);

  it("upgrades an old installation to exactly what a new one gets", async () => {
    // Guards the other direction too: a column added to db/schema.ts without a
    // migration reaches new installations only, and every existing one breaks.
    const old = await database("old");
    const fresh = await database("new");
    for (const s of splitMysql(readFileSync("tests/fixtures/schema-0013.sql", "utf8"))) await old.query(s);
    const up = await setupMysqlSchema(old, quiet);
    expect(up.state).toBe("ours");
    expect(up.applied).toHaveLength(readMigrations(MIGRATIONS).length);
    await setupMysqlSchema(fresh, quiet);
    const shape = async (c: Connection) => ({
      columns: (
        await c.query<RowDataPacket[]>(
          "select concat_ws(' ', table_name, column_name, column_type, is_nullable, ifnull(column_default, '-'), extra) as x from information_schema.columns where table_schema = database() order by table_name, column_name",
        )
      )[0].map((r) => String(r.x).replace(/now\(\)/g, "CURRENT_TIMESTAMP")),
      indexes: (
        await c.query<RowDataPacket[]>(
          "select concat_ws(' ', table_name, non_unique, group_concat(column_name order by seq_in_index)) as x from information_schema.statistics where table_schema = database() group by table_name, index_name, non_unique order by x",
        )
      )[0]
        .map((r) => String(r.x))
        // drizzle's `serial` is UNIQUE as well as the primary key; hand-written
        // migrations leave the redundant second index out.
        .filter((x) => !x.endsWith(" 0 id")),
    });
    const [a, b] = [await shape(old), await shape(fresh)];
    expect(a.columns).toEqual(b.columns);
    expect(a.indexes).toEqual(b.indexes);
    await Promise.all([old.end(), fresh.end()]);
  }, 60_000);

  it("lets two replicas start at the same moment", async () => {
    const a = await database("race");
    const [[{ db }]] = (await a.query("select database() as db")) as unknown as [[{ db: string }]];
    const u = new URL(URL_!);
    u.pathname = `/${db}`;
    const b = await mysql.createConnection(mysqlOptions(u.toString()));
    const res = await Promise.all([setupMysqlSchema(a, quiet), setupMysqlSchema(b, quiet)]);
    expect(res.map((r) => r.state).sort()).toEqual(["empty", "ours"]);
    await Promise.all([a.end(), b.end()]);
  }, 60_000);
});
