// A TimescaleDB database with the current schema, for one test file.
import pg from "pg";
import { setupTimescaleSchema } from "../../api/setup/timescale-schema";

/** Undefined where there is no server to test against; such suites are skipped. */
export const TIMESCALE_TEST_URL = process.env.TIMESCALE_TEST_URL;
if (!TIMESCALE_TEST_URL && process.env.TIMESCALE_REQUIRED) {
  throw new Error("TIMESCALE_REQUIRED is set but TIMESCALE_TEST_URL is empty — no database to test against");
}

export async function createTimescaleDatabase(tag: string): Promise<{ url: string; client: pg.Client; drop: () => Promise<void> }> {
  const root = new pg.Client({ connectionString: TIMESCALE_TEST_URL });
  await root.connect();
  const name = `test_${tag}_${process.pid}`;
  await root.query(`drop database if exists ${name} with (force)`);
  await root.query(`create database ${name}`);
  const url = new URL(TIMESCALE_TEST_URL!);
  url.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  await setupTimescaleSchema(client, { dir: "db/timescale", log: () => undefined });
  return {
    url: url.toString(),
    client,
    drop: async () => {
      await client.end();
      await root.query(`drop database if exists ${name} with (force)`);
      await root.end();
    },
  };
}
