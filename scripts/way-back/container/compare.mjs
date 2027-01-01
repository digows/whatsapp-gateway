// Every row of every tenant table, SQLite against PostgreSQL, independent of the copy's own checks.
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import pg from "pg";
const [file, url, schema] = process.argv.slice(2);
pg.types.setTypeParser(1184, value => new Date(value).toISOString());
pg.types.setTypeParser(1082, value => value);
pg.types.setTypeParser(20, Number);
const sorted = v =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1).map(([k, x]) => [k, sorted(x)]))
    : v;
const db = new Database(file, { readonly: true });
const client = new pg.Client(url);
await client.connect();
const result = {};
let different = 0;
for (
  const { name } of db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all()
)
{
  if (["schema_version", "workspace_binding", "runtime"].includes(name)) continue;
  const kinds = new Map(
    (await client.query(
      "SELECT column_name, data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2",
      [schema, name],
    )).rows.map(r => [r.column_name, r.data_type]),
  );
  const line = (row, sqlite) =>
    JSON.stringify(
      Object.keys(row).sort().map(k =>
      {
        let v = row[k];
        const t = kinds.get(k);
        if (v !== null && sqlite)
        {
          if (t === "jsonb") v = JSON.parse(v);
          if (t?.startsWith("timestamp")) v = new Date(v).toISOString();
        }
        return [k, t === "jsonb" ? sorted(v) : v];
      }),
    );
  const a = db.prepare(`SELECT * FROM ${name}`).all().map(r => line(r, true)).sort();
  const b = (await client.query(`SELECT * FROM "${schema}"."${name}"`)).rows.map(r => line(r, false)).sort();
  const same = a.length === b.length && a.every((v, i) => v === b[i]);
  if (!same) different++;
  result[name] = `${a.length}/${b.length} ${same ? "equal" : "DIFFERENT"} ${
    createHash("sha256").update(b.join("\n")).digest("hex").slice(0, 8)
  }`;
}
console.log(JSON.stringify({ different, tables: result }));
db.close();
await client.end();
process.exit(different ? 1 : 0);
