// A row in every table that refers to a device, gateway, site or organisation.
//
// What a deletion forgets is a table nobody thought of. So the tables are read
// from the database instead of being listed here: one that is added tomorrow
// is covered tomorrow.
import { sql } from "drizzle-orm";
import type { getDb } from "../../api/queries/connection";

type Db = ReturnType<typeof getDb>;

/** What a column refers to, by its name. */
const REFERS_TO: Record<string, keyof Refs> = {
  meter_id: "meter",
  source_meter_id: "meter",
  bess_meter_id: "meter",
  pcc_meter_id: "meter",
  grid_meter_id: "meter",
  part_of_id: "meter",
  gateway_id: "gateway",
  site_id: "site",
  org_id: "org",
};

export interface Refs {
  meter: number;
  gateway: number;
  site: number;
  org: number;
}

interface Column {
  t: string;
  c: string;
  type: string;
  full: string;
  required: number;
}

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => ((await db.execute(query)) as unknown as [T[]])[0];

let known: Promise<Map<string, Column[]>> | undefined;
const tables = (db: Db): Promise<Map<string, Column[]>> => (known ??= readTables(db));

async function readTables(db: Db): Promise<Map<string, Column[]>> {
  const columns = await rowsOf<Column>(
    db,
    sql`select table_name as t, column_name as c, data_type as type, column_type as full,
               (is_nullable = 'NO' and column_default is null and extra not like '%auto_increment%' and extra not like '%GENERATED%') as required
          from information_schema.columns where table_schema = database() order by table_name, ordinal_position`,
  );
  const map = new Map<string, Column[]>();
  for (const col of columns) map.set(col.t, [...(map.get(col.t) ?? []), col]);
  return map;
}

let n = 0;

function madeUp({ type, full }: Column): unknown {
  n++;
  if (type === "enum") return /'([^']*)'/.exec(full)![1];
  if (type === "json") return "[]";
  if (type === "timestamp" || type === "datetime") return new Date();
  if (/int|double|float|decimal/.test(type)) return type === "tinyint" ? 0 : n;
  return `x${n}`;
}

/** Fills them, switched off where they can be. Returns the names of the tables. */
export async function fillEveryTable(db: Db, refs: Refs, except: string[] = []): Promise<string[]> {
  const filled: string[] = [];
  for (const [table, columns] of await tables(db)) {
    if (except.includes(table) || !columns.some((col) => REFERS_TO[col.c])) continue;
    const values = columns.flatMap((col): Array<[string, unknown]> => {
      if (REFERS_TO[col.c]) return [[col.c, refs[REFERS_TO[col.c]]]];
      if (col.c === "enabled") return [[col.c, 0]];
      return Number(col.required) === 1 ? [[col.c, madeUp(col)]] : [];
    });
    await db.execute(
      sql`insert into ${sql.identifier(table)} (${sql.join(values.map(([c]) => sql.identifier(c)), sql`, `)})
          values (${sql.join(values.map(([, v]) => sql`${v}`), sql`, `)})`,
    );
    filled.push(table);
  }
  return filled;
}

/** How many rows refer to each of these, as "table.column". */
export async function referencesTo(db: Db, refs: Partial<Refs>): Promise<Record<string, number>> {
  const counts = [...(await tables(db))].flatMap(([table, columns]) =>
    columns
      .filter(({ c }) => refs[REFERS_TO[c]] !== undefined)
      .map(({ c }) => sql`select ${`${table}.${c}`} as what, count(*) as n from ${sql.identifier(table)} where ${sql.identifier(c)} = ${refs[REFERS_TO[c]]}`),
  );
  const rows = await rowsOf<{ what: string; n: number }>(db, sql.join(counts, sql` union all `));
  return Object.fromEntries(rows.filter((r) => Number(r.n) > 0).map((r) => [r.what, Number(r.n)]));
}
