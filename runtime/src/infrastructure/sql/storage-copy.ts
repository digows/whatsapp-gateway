import { GatewayIdentifierSchema } from "@digows/whatsapp-gateway-contracts";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import pg from "pg";
import { z } from "zod";
import {
  databaseSchema,
  migrateGatewayStorage,
  type PostgresStorageConfiguration,
  PostgresStorageConfigurationSchema,
  quotedSchema,
  schemaVersion,
} from "./storage.ts";

/**
 * Every table a copy carries, in an order that satisfies each foreign key. `runtime` rows describe the processes that
 * were alive at the source and are never copied; `schema_version` and `workspace_binding` belong to the destination.
 */
const copiedTables = [
  "account",
  "authentication",
  "operation",
  "event",
  "media",
  "pacing",
  "delivery",
  "command",
  "desired_account",
  "public_event",
  "webhook_destination",
  "webhook_delivery",
  "stream_receipt",
  "stream_cursor",
  "message_snapshot",
] as const;
type CopiedTable = typeof copiedTables[number];
type SqliteDatabase = InstanceType<typeof Database>;
type CellValue = string | number | boolean | null;
type Row = Readonly<Record<string, CellValue>>;
/** The PostgreSQL types of the gateway tables and the cast each value is written with. */
const postgresCasts: Readonly<Record<string, string>> = {
  "uuid": "uuid",
  "text": "text",
  "integer": "integer",
  "bigint": "bigint",
  "smallint": "smallint",
  "boolean": "boolean",
  "jsonb": "jsonb",
  "date": "date",
  "timestamp with time zone": "timestamptz",
};
interface PostgresColumn
{
  readonly name: string;
  readonly type: string;
}
interface PostgresColumnRow
{
  readonly table_name: string;
  readonly column_name: string;
  readonly data_type: string;
}
interface SqliteColumnRow
{
  readonly name: string;
}
interface KeyRow
{
  readonly category: string;
  readonly key_id: string;
  readonly digest: string;
}
interface CountRow
{
  readonly count: string;
}
/** What a copy moved: the rows of each table and the key rows whose bytes were confirmed at the destination. */
export interface StorageCopyReport
{
  readonly workspaceId: string;
  readonly rows: Readonly<Record<CopiedTable, number>>;
  readonly keysVerified: number;
}
export class StorageCopyRefusedError extends Error
{
  override readonly name = "StorageCopyRefusedError";
}
const parameterLimit = 60000;

/**
 * Copies one stopped SQLite workspace file into an empty PostgreSQL gateway schema, in one transaction. The file is
 * read only through SQLite, so writes still in its WAL are part of the copy, and it is never written: no checkpoint,
 * no journal change. Before committing, every table's row count and the sha256 of every key row must match.
 */
export async function importSqliteStorage(sourceFilename: string, input: unknown): Promise<StorageCopyReport>
{
  const configuration = PostgresStorageConfigurationSchema.parse(input);
  const source = openStoppedSqlite(sourceFilename);
  try
  {
    const workspaceId = sqliteWorkspace(source);
    const client = new pg.Client({ connectionString: configuration.url });
    await client.connect();
    try
    {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      try
      {
        await client.query("SELECT set_config('gateway.workspace_id',$1,true)", [workspaceId]);
        const columns = await postgresColumns(client, configuration);
        await assertPostgresVersion(client, configuration);
        await assertPostgresEmpty(client, configuration);
        const report = source.transaction(() => readSqliteTables(source, workspaceId))();
        for (const table of copiedTables)
        {
          await insertPostgresRows(
            client,
            configuration,
            table,
            columns.get(table) ?? [],
            report.tables[table],
          );
        }
        const rows = await assertPostgresCounts(client, configuration, workspaceId, report.tables);
        const keysVerified = assertKeys(
          sqliteKeys(report.tables.authentication),
          await postgresKeys(client, configuration, workspaceId),
        );
        await client.query("COMMIT");
        return { workspaceId, rows, keysVerified };
      }
      catch (error)
      {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
    }
    finally
    {
      await client.end();
    }
  }
  finally
  {
    source.close();
  }
}

/**
 * Copies one workspace from a PostgreSQL gateway schema into a new SQLite file, the way back after PostgreSQL has
 * exchanged messages. The destination must not exist; on any failure the file this created is removed. Before the
 * SQLite transaction commits, every table's row count and the sha256 of every key row must match.
 */
async function workspaceAccountIds(
  client: pg.Client,
  configuration: PostgresStorageConfiguration,
  workspaceId: string,
): Promise<string[]>
{
  const accounts = await client.query<{ id: string }>(
    `SELECT id FROM ${quotedSchema(databaseSchema(configuration))}.account WHERE workspace_id=$1 ORDER BY id`,
    [workspaceId],
  );
  return accounts.rows.map(({ id }) => id);
}
/**
 * Takes, on the export's own session and before its snapshot, the lock every gateway holds while it owns an account,
 * for each account of the workspace, and keeps them until the snapshot is read. A gateway still holding one would go
 * on using the same credentials as the file being written, and a gateway started from that file would replace its
 * session.
 */
async function lockWorkspaceAccounts(
  client: pg.Client,
  configuration: PostgresStorageConfiguration,
  workspaceId: string,
): Promise<string[]>
{
  const accounts = await workspaceAccountIds(client, configuration, workspaceId);
  for (const id of accounts)
  {
    const lock = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended($1,0)) acquired",
      [`${workspaceId}:${id}`],
    );
    if (!lock.rows[0]?.acquired)
    {
      throw new StorageCopyRefusedError(
        "The workspace still has a running gateway; stop it before exporting",
      );
    }
  }
  return accounts;
}
export async function exportSqliteStorage(
  input: unknown,
  requestedWorkspaceId: string,
  destinationFilename: string,
): Promise<StorageCopyReport>
{
  const configuration = PostgresStorageConfigurationSchema.parse(input);
  const workspaceId = GatewayIdentifierSchema.parse(requestedWorkspaceId);
  for (const filename of [destinationFilename, `${destinationFilename}-wal`, `${destinationFilename}-shm`])
  {
    if (existsSync(filename)) throw new StorageCopyRefusedError("The SQLite destination already exists");
  }
  const client = new pg.Client({ connectionString: configuration.url });
  await client.connect();
  let created = false;
  try
  {
    // The locks come before the snapshot: a gateway that stops after the snapshot was taken would leave keys newer
    // than the ones copied.
    await client.query("SELECT set_config('gateway.workspace_id',$1,false)", [workspaceId]);
    await assertPostgresVersion(client, configuration);
    const lockedAccounts = await lockWorkspaceAccounts(client, configuration, workspaceId);
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SELECT set_config('gateway.workspace_id',$1,true)", [workspaceId]);
    const snapshotAccounts = await workspaceAccountIds(client, configuration, workspaceId);
    if (snapshotAccounts.join() !== lockedAccounts.join())
    {
      throw new StorageCopyRefusedError(
        "The workspace's accounts changed while exporting; stop its gateways and try again",
      );
    }
    const columns = await postgresColumns(client, configuration);
    const tables = {} as Record<CopiedTable, readonly Row[]>;
    for (const table of copiedTables)
    {
      tables[table] = await readPostgresRows(
        client,
        configuration,
        workspaceId,
        table,
        columns.get(table) ?? [],
      );
    }
    const sourceKeys = await postgresKeys(client, configuration, workspaceId);
    await client.query("COMMIT");
    await client.query("SELECT pg_advisory_unlock_all()");
    created = true;
    await migrateGatewayStorage({
      engine: "sqlite",
      mode: "local",
      workspaceId,
      filename: destinationFilename,
    });
    const destination = new Database(destinationFilename, { fileMustExist: true, timeout: 1000 });
    try
    {
      destination.pragma("foreign_keys = ON");
      return destination.transaction(() =>
      {
        for (const table of copiedTables)
        {
          if (sqliteCount(destination, table, workspaceId) !== 0)
          {
            throw new StorageCopyRefusedError("The SQLite destination is not empty");
          }
        }
        for (const table of copiedTables) insertSqliteRows(destination, table, tables[table]);
        const rows = {} as Record<CopiedTable, number>;
        for (const table of copiedTables)
        {
          rows[table] = sqliteCount(destination, table, workspaceId);
          if (rows[table] !== tables[table].length)
          {
            throw new Error(`Copied row count differs in ${table}`);
          }
        }
        const keysVerified = assertKeys(
          sqliteKeys(
            destination.prepare(
              "SELECT category,key_id,serialized_value FROM authentication WHERE workspace_id=?",
            ).all(workspaceId) as Row[],
          ),
          sourceKeys,
        );
        return { workspaceId, rows, keysVerified };
      })();
    }
    finally
    {
      destination.close();
    }
  }
  catch (error)
  {
    await client.query("ROLLBACK").catch(() => undefined);
    if (created)
    {
      for (
        const filename of [destinationFilename, `${destinationFilename}-wal`, `${destinationFilename}-shm`]
      )
      {
        rmSync(filename, { force: true });
      }
    }
    throw error;
  }
  finally
  {
    await client.end();
  }
}

function openStoppedSqlite(filename: string): SqliteDatabase
{
  if (!existsSync(filename))
  {
    throw new StorageCopyRefusedError(
      existsSync(`${filename}-wal`)
        ? "The SQLite WAL is present without its database file; copy the .sqlite, -wal and -shm files together"
        : "The SQLite source does not exist",
    );
  }
  if (!statSync(filename).isFile()) throw new StorageCopyRefusedError("The SQLite source is not a file");
  // A read-only connection applies the WAL in what it reads and never checkpoints, so neither the database file nor
  // its WAL changes. It needs a WAL index: when the source has no -shm (a gateway locks exclusively and keeps its
  // index in memory), SQLite creates one, and closing the copy removes it again.
  const createdIndex = !existsSync(`${filename}-shm`);
  const database = new Database(filename, { readonly: true, fileMustExist: true, timeout: 0 });
  const close = database.close.bind(database);
  database.close = () =>
  {
    const closed = close();
    if (createdIndex) rmSync(`${filename}-shm`, { force: true });
    return closed;
  };
  try
  {
    // A running gateway holds the file exclusively, so even this read fails while it is up.
    database.prepare("SELECT count(*) FROM sqlite_master").get();
    return database;
  }
  catch (error)
  {
    database.close();
    if (
      error instanceof Error
      && /SQLITE_BUSY|database is locked/i.test(`${String(Reflect.get(error, "code"))} ${error.message}`)
    )
    {
      throw new StorageCopyRefusedError("The SQLite file is in use; stop the gateway that owns it first");
    }
    throw error;
  }
}

function sqliteWorkspace(database: SqliteDatabase): string
{
  const version: unknown = database.prepare("SELECT version FROM schema_version").all();
  if (!z.array(z.object({ version: z.literal(schemaVersion) })).length(1).safeParse(version).success)
  {
    throw new StorageCopyRefusedError(
      "The SQLite source is not at this gateway's schema version; migrate it first",
    );
  }
  const binding = z.array(z.object({ workspace_id: GatewayIdentifierSchema })).length(1).safeParse(
    database.prepare("SELECT workspace_id FROM workspace_binding").all(),
  );
  if (!binding.success) throw new StorageCopyRefusedError("The SQLite source has no workspace binding");
  return binding.data[0]!.workspace_id;
}

interface SqliteTables
{
  readonly tables: Readonly<Record<CopiedTable, readonly Row[]>>;
}
function readSqliteTables(database: SqliteDatabase, workspaceId: string): SqliteTables
{
  const tables = {} as Record<CopiedTable, readonly Row[]>;
  for (const table of copiedTables)
  {
    const other = database.prepare(`SELECT count(*) count FROM "${table}" WHERE workspace_id<>?`).get(
      workspaceId,
    ) as {
      readonly count: number;
    };
    if (other.count !== 0)
    {
      throw new StorageCopyRefusedError("The SQLite source holds another workspace's rows");
    }
    tables[table] = database.prepare(`SELECT * FROM "${table}" WHERE workspace_id=?`).all(
      workspaceId,
    ) as Row[];
  }
  return { tables };
}

async function postgresColumns(
  client: pg.Client,
  configuration: PostgresStorageConfiguration,
): Promise<ReadonlyMap<CopiedTable, readonly PostgresColumn[]>>
{
  const rows = (await client.query<PostgresColumnRow>(
    "SELECT table_name,column_name,data_type FROM information_schema.columns WHERE table_schema=$1 ORDER BY table_name,ordinal_position",
    [databaseSchema(configuration)],
  )).rows;
  const columns = new Map<CopiedTable, PostgresColumn[]>();
  for (const table of copiedTables)
  {
    const found = rows.filter(row => row.table_name === table).map(row =>
    {
      if (!postgresCasts[row.data_type])
      {
        throw new StorageCopyRefusedError(`Unsupported PostgreSQL column type ${row.data_type} in ${table}`);
      }
      return { name: row.column_name, type: row.data_type };
    });
    if (found.length === 0) throw new StorageCopyRefusedError(`The PostgreSQL schema has no table ${table}`);
    columns.set(table, found);
  }
  return columns;
}

async function assertPostgresVersion(
  client: pg.Client,
  configuration: PostgresStorageConfiguration,
): Promise<void>
{
  const rows: unknown =
    (await client.query(`SELECT version FROM ${quotedSchema(databaseSchema(configuration))}.schema_version`))
      .rows;
  if (!z.array(z.object({ version: z.literal(schemaVersion) })).length(1).safeParse(rows).success)
  {
    throw new StorageCopyRefusedError(
      "The PostgreSQL schema is not at this gateway's schema version; migrate it first",
    );
  }
}

async function assertPostgresEmpty(
  client: pg.Client,
  configuration: PostgresStorageConfiguration,
): Promise<void>
{
  for (const table of [...copiedTables, "runtime"])
  {
    const row = (await client.query<CountRow>(
      `SELECT count(*)::text count FROM ${qualified(configuration, table)}`,
    )).rows[0];
    if (row?.count !== "0") throw new StorageCopyRefusedError("The PostgreSQL destination is not empty");
  }
}

async function insertPostgresRows(
  client: pg.Client,
  configuration: PostgresStorageConfiguration,
  table: CopiedTable,
  columns: readonly PostgresColumn[],
  rows: readonly Row[],
): Promise<void>
{
  if (rows.length === 0) return;
  const names = columns.map(column => column.name);
  for (const row of rows)
  {
    const sourceNames = Object.keys(row).sort();
    if (sourceNames.join(",") !== [...names].sort().join(","))
    {
      throw new StorageCopyRefusedError(`The SQLite and PostgreSQL columns of ${table} differ`);
    }
    break;
  }
  const batchSize = Math.max(1, Math.floor(parameterLimit / columns.length));
  for (let start = 0; start < rows.length; start += batchSize)
  {
    const batch = rows.slice(start, start + batchSize);
    const values: CellValue[] = [];
    const tuples = batch.map(row =>
      `(${
        columns.map(column =>
        {
          values.push(postgresValue(column, row[column.name] ?? null));
          return `$${values.length}::${postgresCasts[column.type]}`;
        }).join(",")
      })`
    );
    await client.query(
      `INSERT INTO ${qualified(configuration, table)} (${names.map(name => `"${name}"`).join(",")}) VALUES ${
        tuples.join(",")
      }`,
      values,
    );
  }
}

function postgresValue(column: PostgresColumn, value: CellValue): CellValue
{
  if (value === null) return null;
  if (column.type === "boolean") return value === 1 || value === true;
  return value;
}

async function readPostgresRows(
  client: pg.Client,
  configuration: PostgresStorageConfiguration,
  workspaceId: string,
  table: CopiedTable,
  columns: readonly PostgresColumn[],
): Promise<readonly Row[]>
{
  const selected = columns.map(column =>
  {
    const name = `"${column.name}"`;
    switch (column.type)
    {
      // The format the SQLite code writes and compares: ISO 8601 in UTC with milliseconds.
      case "timestamp with time zone":
        return `to_char(${name} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ${name}`;
      case "boolean":
        return `${name}::integer ${name}`;
      case "uuid":
      case "jsonb":
      case "date":
      case "bigint":
        return `${name}::text ${name}`;
      default:
        return name;
    }
  });
  const rows = (await client.query<Record<string, CellValue>>(
    `SELECT ${selected.join(",")} FROM ${qualified(configuration, table)} WHERE workspace_id=$1`,
    [workspaceId],
  )).rows;
  const bigints = columns.filter(column => column.type === "bigint").map(column => column.name);
  if (bigints.length === 0) return rows;
  return rows.map(row =>
  {
    const converted: Record<string, CellValue> = { ...row };
    for (const name of bigints)
    {
      const value = row[name];
      if (typeof value === "string")
      {
        const number = Number(value);
        if (!Number.isSafeInteger(number))
        {
          throw new Error(`An integer in ${table}.${name} does not fit SQLite`);
        }
        converted[name] = number;
      }
    }
    return converted;
  });
}

async function assertPostgresCounts(
  client: pg.Client,
  configuration: PostgresStorageConfiguration,
  workspaceId: string,
  tables: Readonly<Record<CopiedTable, readonly Row[]>>,
): Promise<Record<CopiedTable, number>>
{
  const counts = {} as Record<CopiedTable, number>;
  for (const table of copiedTables)
  {
    const row = (await client.query<CountRow>(
      `SELECT count(*)::text count FROM ${qualified(configuration, table)} WHERE workspace_id=$1`,
      [workspaceId],
    )).rows[0];
    counts[table] = Number(row?.count);
    if (counts[table] !== tables[table].length) throw new Error(`Copied row count differs in ${table}`);
  }
  return counts;
}

async function postgresKeys(
  client: pg.Client,
  configuration: PostgresStorageConfiguration,
  workspaceId: string,
): Promise<readonly string[]>
{
  const rows = (await client.query<KeyRow>(
    `SELECT category,key_id,encode(sha256(convert_to(serialized_value,'UTF8')),'hex') digest FROM ${
      qualified(configuration, "authentication")
    } WHERE workspace_id=$1`,
    [workspaceId],
  )).rows;
  return rows.map(row => keyLine(row.category, row.key_id, row.digest)).sort();
}

function sqliteKeys(rows: readonly Row[]): readonly string[]
{
  return rows.map(row =>
    keyLine(
      String(row["category"]),
      String(row["key_id"]),
      createHash("sha256").update(String(row["serialized_value"]), "utf8").digest("hex"),
    )
  ).sort();
}

function keyLine(category: string, keyId: string, digest: string): string
{
  return `${category}\u0000${keyId}\u0000${digest}`;
}

function assertKeys(source: readonly string[], destination: readonly string[]): number
{
  if (source.length !== destination.length || source.some((line, index) => line !== destination[index]))
  {
    throw new Error("Copied key rows differ from the source");
  }
  return destination.length;
}

function sqliteCount(database: SqliteDatabase, table: CopiedTable, workspaceId: string): number
{
  return (database.prepare(`SELECT count(*) count FROM "${table}" WHERE workspace_id=?`).get(workspaceId) as {
    readonly count: number;
  }).count;
}

function insertSqliteRows(database: SqliteDatabase, table: CopiedTable, rows: readonly Row[]): void
{
  const first = rows[0];
  if (!first) return;
  const declared =
    (database.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as SqliteColumnRow[])
      .map(column => column.name);
  const names = Object.keys(first);
  if ([...names].sort().join(",") !== [...declared].sort().join(","))
  {
    throw new StorageCopyRefusedError(`The PostgreSQL and SQLite columns of ${table} differ`);
  }
  const statement = database.prepare(
    `INSERT INTO "${table}" (${names.map(name => `"${name}"`).join(",")}) VALUES (${
      names.map(() => "?").join(",")
    })`,
  );
  for (const row of rows) statement.run(...names.map(name => row[name] ?? null));
}

function qualified(configuration: PostgresStorageConfiguration, table: string): string
{
  return `${quotedSchema(databaseSchema(configuration))}."${table}"`;
}
