// A MySQL database with the current schema, for one test file.
//
// The code under test opens its connection from DATABASE_URL when it is first
// imported, so a test file calls this first and imports the code afterwards.
import mysql from "mysql2/promise";
import { mysqlOptions } from "../../api/lib/mysql-url";
import { setupMysqlSchema } from "../../api/setup/mysql-schema";

/** Undefined where there is no server to test against; such suites are skipped. */
export const MYSQL_TEST_URL = process.env.MYSQL_TEST_URL;
if (!MYSQL_TEST_URL && process.env.MYSQL_REQUIRED) {
  throw new Error("MYSQL_REQUIRED is set but MYSQL_TEST_URL is empty — no database to test against");
}

export async function createTestDatabase(tag: string): Promise<{ drop: () => Promise<void> }> {
  const root = await mysql.createConnection(mysqlOptions(MYSQL_TEST_URL!));
  const name = `test_${tag}_${process.pid}`;
  await root.query(`DROP DATABASE IF EXISTS \`${name}\``);
  await root.query(`CREATE DATABASE \`${name}\``);
  const url = new URL(MYSQL_TEST_URL!);
  url.pathname = `/${name}`;
  const conn = await mysql.createConnection(mysqlOptions(url.toString()));
  await setupMysqlSchema(conn, { snapshotFile: "db/snapshot/schema.sql", migrationsDir: "db/migrations", log: () => undefined });
  await conn.end();
  process.env.DATABASE_URL = url.toString();
  return {
    drop: async () => {
      await root.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await root.end();
    },
  };
}
