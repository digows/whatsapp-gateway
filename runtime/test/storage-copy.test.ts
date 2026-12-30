import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import {
  exportSqliteStorage,
  importSqliteStorage,
  StorageCopyRefusedError,
} from "../src/infrastructure/sql/storage-copy.ts";
import { migrateGatewayStorage, openGatewayStorage } from "../src/infrastructure/sql/storage.ts";
import { testDatabaseSchema, testSchemaSetting } from "./support/database-schema.ts";

const temporaryRoot = process.env["TMPDIR"];
const postgresUrl = process.env["GATEWAY_TEST_DATABASE_URL"];
const adminUrl = process.env["GATEWAY_TEST_ADMIN_DATABASE_URL"];
if (!temporaryRoot || !postgresUrl || !adminUrl) throw new Error("Explicit owned fixtures required");
type Cell = string | number | null;
type Table = Readonly<Record<string, readonly Cell[][]>>;
const timestamp = "2026-12-30T04:05:06.789Z";
const later = "2026-12-30T05:06:07.008Z";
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
const jsonColumns = new Set([
  "native_ids",
  "message",
  "reference",
  "recent_times",
  "command",
  "response",
  "envelope",
  "receipt",
]);

/** One or more rows in every table the copy carries, plus a `runtime` row it must leave behind. */
function sampleRows(workspaceId: string, accountId: string): Table
{
  const eventId = randomUUID();
  const destinationId = randomUUID();
  return {
    account: [[workspaceId, accountId, "CONNECTED", 3, "100@s.whatsapp.net", null, "551100000000", null]],
    authentication: [
      [
        workspaceId,
        accountId,
        "credentials",
        "default",
        JSON.stringify({ noiseKey: "AAEC", me: "100@s.whatsapp.net" }),
      ],
      [workspaceId, accountId, "session", "200.0", "{\"chains\": {\"a\":1},  \"spacing\" : \"kept\"}"],
      [workspaceId, accountId, "sender-key", "120363@g.us::200::0", "{\"name\":\"ação ✓\"}"],
    ],
    operation: [[
      workspaceId,
      accountId,
      "operation-1",
      "digest-1",
      "[\"native-1\",\"native-2\"]",
      2,
      "ACCEPTED",
    ]],
    event: [
      [
        workspaceId,
        accountId,
        randomUUID(),
        "{\"text\":\"olá\"}",
        "native-bytes",
        "MESSAGE",
        null,
        timestamp,
      ],
      [workspaceId, accountId, randomUUID(), null, "native-other", "NORMALIZATION_FAILED", "Error", later],
    ],
    media: [[workspaceId, accountId, "source-1", "{\"kind\":\"image\"}"]],
    pacing: [[workspaceId, accountId, later, timestamp, later, "[1798606396253]", "2026-12-30", 4]],
    delivery: [[workspaceId, accountId, "message-1", "READ", "200@s.whatsapp.net", timestamp]],
    command: [[
      workspaceId,
      accountId,
      randomUUID(),
      1,
      "digest-2",
      "{\"type\":\"send\"}",
      "COMPLETED",
      "{\"state\":\"COMPLETED\"}",
      null,
      null,
      null,
      timestamp,
      null,
    ]],
    desired_account: [[workspaceId, accountId, 2, 1, randomUUID(), 2, 0]],
    public_event: [[workspaceId, accountId, eventId, 1, "{\"id\":\"event\"}", timestamp]],
    webhook_destination: [[
      workspaceId,
      accountId,
      destinationId,
      "https://example.invalid/hook",
      "secret",
      1,
      60000,
    ]],
    webhook_delivery: [[
      workspaceId,
      accountId,
      destinationId,
      eventId,
      1,
      "{\"body\":true}",
      "SUCCEEDED",
      1,
      timestamp,
      later,
      later,
      null,
      null,
      200,
      null,
    ]],
    stream_receipt: [[
      workspaceId,
      accountId,
      "gateway:v1:commands",
      "1-0",
      "digest-3",
      "{\"status\":\"QUEUED\"}",
    ]],
    stream_cursor: [
      [workspaceId, accountId, "gateway:v1:events", "events", 1, randomUUID(), 2, later],
      [workspaceId, accountId, "gateway:v1:results", "results", 0, null, null, null],
    ],
    message_snapshot: [[
      workspaceId,
      accountId,
      "200@s.whatsapp.net",
      "message-1",
      "200@s.whatsapp.net",
      1,
      "INBOUND",
      "{\"text\":\"olá\"}",
      "native",
      timestamp,
      later,
      "PROVIDER",
      1,
      0,
    ]],
    runtime: [[workspaceId, randomUUID(), 10, 0, later]],
  };
}

function insertRows(database: InstanceType<typeof Database>, rows: Table): void
{
  database.transaction(() =>
  {
    for (const [table, values] of Object.entries(rows))
    {
      for (const row of values)
      {
        database.prepare(`INSERT INTO "${table}" VALUES (${row.map(() => "?").join(",")})`).run(...row);
      }
    }
  })();
}

function tableRows(filename: string): Record<string, unknown[]>
{
  const database = new Database(filename, { readonly: true });
  try
  {
    const result: Record<string, unknown[]> = {};
    for (const table of copiedTables)
    {
      result[table] = (database.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[]).map(
        row =>
          Object.fromEntries(
            Object.entries(row).map((
              [name, value],
            ) => [name, jsonColumns.has(name) && typeof value === "string" ? JSON.parse(value) : value]),
          ),
      ).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    }
    return result;
  }
  finally
  {
    database.close();
  }
}

function digest(filename: string): string
{
  return existsSync(filename) ? createHash("sha256").update(readFileSync(filename)).digest("hex") : "absent";
}

interface IsolatedDatabase
{
  readonly runtimeUrl: string;
  readonly adminUrl: string;
  readonly drop: () => Promise<void>;
}
async function isolatedDatabase(): Promise<IsolatedDatabase>
{
  const name = "gateway_copy_" + randomUUID().replaceAll("-", "");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const isolatedAdmin = new URL(adminUrl!);
  isolatedAdmin.pathname = "/" + name;
  const isolatedRuntime = new URL(postgresUrl!);
  isolatedRuntime.pathname = "/" + name;
  await migrateGatewayStorage({
    engine: "postgresql",
    url: isolatedAdmin.toString(),
    mode: "cluster",
    ...testSchemaSetting,
  });
  const client = new pg.Client({ connectionString: isolatedAdmin.toString() });
  await client.connect();
  const schema = client.escapeIdentifier(testDatabaseSchema);
  const role = client.escapeIdentifier(decodeURIComponent(isolatedRuntime.username));
  await client.query(
    `GRANT USAGE ON SCHEMA ${schema} TO ${role}; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`,
  );
  await client.end();
  return {
    runtimeUrl: isolatedRuntime.toString(),
    adminUrl: isolatedAdmin.toString(),
    drop: async () =>
    {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

async function sqliteWorkspace(
  directory: string,
  name: string,
): Promise<{ filename: string; workspaceId: string }>
{
  const workspaceId = randomUUID();
  const filename = join(directory, name);
  await migrateGatewayStorage({ engine: "sqlite", mode: "local", workspaceId, filename });
  return { filename, workspaceId };
}

test("a SQLite workspace copies into PostgreSQL and back with every row, key byte and timestamp intact", async () =>
{
  const directory = await mkdtemp(join(temporaryRoot, "gateway-copy-"));
  const database = await isolatedDatabase();
  try
  {
    const { filename, workspaceId } = await sqliteWorkspace(directory, "source.sqlite");
    const accountId = randomUUID();
    const source = new Database(filename);
    insertRows(source, sampleRows(workspaceId, accountId));
    source.close();
    const before = [digest(filename), digest(`${filename}-wal`)];
    const configuration = {
      engine: "postgresql",
      url: database.runtimeUrl,
      mode: "cluster",
      ...testSchemaSetting,
    };
    const imported = await importSqliteStorage(filename, configuration);
    assert.deepEqual(
      [digest(filename), digest(`${filename}-wal`)],
      before,
      "the source file is never written",
    );
    assert.equal(imported.workspaceId, workspaceId);
    assert.equal(imported.keysVerified, 3);
    assert.equal(imported.rows.stream_cursor, 2);
    assert.equal(imported.rows.event, 2);
    const storage = await openGatewayStorage(configuration);
    try
    {
      const workspace = storage.workspace(workspaceId);
      assert.equal((await workspace.account(accountId)).state, "CONNECTED");
      assert.equal(
        await workspace.readAuthentication(accountId, "session", "200.0"),
        "{\"chains\": {\"a\":1},  \"spacing\" : \"kept\"}",
      );
    }
    finally
    {
      await storage.close();
    }
    const admin = new pg.Client({ connectionString: database.adminUrl });
    await admin.connect();
    try
    {
      const runtimes = await admin.query(
        `SELECT count(*)::int count FROM ${admin.escapeIdentifier(testDatabaseSchema)}.runtime`,
      );
      assert.deepEqual(runtimes.rows, [{ count: 0 }], "runtime rows are never copied");
    }
    finally
    {
      await admin.end();
    }
    await assert.rejects(
      importSqliteStorage(filename, configuration),
      StorageCopyRefusedError,
      "a second copy is refused",
    );
    const returned = join(directory, "returned.sqlite");
    const exported = await exportSqliteStorage(configuration, workspaceId, returned);
    assert.deepEqual(exported.rows, imported.rows);
    assert.equal(exported.keysVerified, 3);
    assert.equal(statSync(returned).mode & 0o077, 0, "the new file is private");
    assert.deepEqual(tableRows(returned), tableRows(filename));
    await assert.rejects(
      exportSqliteStorage(configuration, workspaceId, returned),
      StorageCopyRefusedError,
      "an existing destination is refused",
    );
  }
  finally
  {
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a gateway killed with writes still in its WAL copies them, and the source files are left as they were", async () =>
{
  const directory = await mkdtemp(join(temporaryRoot, "gateway-copy-wal-"));
  const database = await isolatedDatabase();
  try
  {
    const { filename, workspaceId } = await sqliteWorkspace(directory, "killed.sqlite");
    const accountId = randomUUID();
    const rows = JSON.stringify(sampleRows(workspaceId, accountId));
    // Writes the way a running gateway does, exclusive and in WAL, then dies before any checkpoint.
    const child = spawn(process.execPath, [
      "--input-type=module",
      "-e",
      `import Database from "better-sqlite3";
       const database = new Database(process.argv[1]);
       database.pragma("locking_mode = EXCLUSIVE");
       database.pragma("journal_mode = WAL");
       database.pragma("wal_autocheckpoint = 0");
       const rows = JSON.parse(process.argv[2]);
       database.transaction(() => { for (const [table, values] of Object.entries(rows)) for (const row of values)
         database.prepare('INSERT INTO "' + table + '" VALUES (' + row.map(() => "?").join(",") + ")").run(...row); })();
       process.stdout.write("written\\n");
       setInterval(() => undefined, 1000);`,
      filename,
      rows,
    ], { cwd: new URL("..", import.meta.url), stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) =>
    {
      child.stdout.on("data", (data: Buffer) =>
      {
        if (data.toString().includes("written")) resolve();
      });
      child.on("exit", code => reject(new Error(`writer exited with ${code}`)));
    });
    const configuration = {
      engine: "postgresql",
      url: database.runtimeUrl,
      mode: "cluster",
      ...testSchemaSetting,
    };
    await assert.rejects(
      importSqliteStorage(filename, configuration),
      /in use/,
      "a file its gateway still holds is refused",
    );
    child.kill("SIGKILL");
    await new Promise(resolve => child.once("exit", resolve));
    assert.ok(statSync(`${filename}-wal`).size > 0, "the writes are still only in the WAL");
    const before = [digest(filename), digest(`${filename}-wal`), digest(`${filename}-shm`)];
    const imported = await importSqliteStorage(filename, configuration);
    assert.deepEqual(
      [digest(filename), digest(`${filename}-wal`), digest(`${filename}-shm`)],
      before,
      "no checkpoint touched the source",
    );
    assert.equal(imported.rows.account, 1);
    assert.equal(imported.rows.authentication, 3);
    assert.equal(imported.keysVerified, 3);
    // A copy that left the WAL behind loses exactly those writes, so the tool refuses a WAL without its file.
    const orphaned = join(directory, "orphaned.sqlite");
    await copyFile(`${filename}-wal`, `${orphaned}-wal`);
    await assert.rejects(importSqliteStorage(orphaned, configuration), /WAL is present without its database/);
  }
  finally
  {
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an export is refused, and writes no file, while a gateway still owns an account of the workspace", async () =>
{
  const directory = await mkdtemp(join(temporaryRoot, "gateway-copy-running-"));
  const database = await isolatedDatabase();
  const configuration = {
    engine: "postgresql",
    url: database.runtimeUrl,
    mode: "cluster",
    ...testSchemaSetting,
  } as const;
  const storage = await openGatewayStorage(configuration);
  try
  {
    const workspaceId = randomUUID();
    const workspace = storage.workspace(workspaceId);
    await workspace.createAccount();
    const { accountId } = await workspace.createAccount();
    const lease = await workspace.acquire(accountId);
    const destination = join(directory, "running.sqlite");
    await assert.rejects(
      exportSqliteStorage(configuration, workspaceId, destination),
      (error: unknown) => error instanceof StorageCopyRefusedError && /running gateway/.test(error.message),
    );
    for (const file of [destination, `${destination}-wal`, `${destination}-shm`])
    {
      assert.equal(existsSync(file), false);
    }
    assert.equal(lease.alive, true, "the refused export leaves the owner as it was");
    await lease.release();
    const exported = await exportSqliteStorage(configuration, workspaceId, destination);
    assert.equal(exported.rows.account, 2);
    // The export let go of every lock: the account can be owned again.
    const again = await workspace.acquire(accountId);
    await again.release();
  }
  finally
  {
    await storage.close();
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an owner that writes a key and stops while an export is starting has that key in the file", async () =>
{
  const directory = await mkdtemp(join(temporaryRoot, "gateway-copy-race-"));
  const database = await isolatedDatabase();
  const configuration = {
    engine: "postgresql",
    url: database.runtimeUrl,
    mode: "cluster",
    ...testSchemaSetting,
  } as const;
  const storage = await openGatewayStorage(configuration);
  const admin = new pg.Client({ connectionString: database.adminUrl });
  await admin.connect();
  try
  {
    const workspaceId = randomUUID();
    const workspace = storage.workspace(workspaceId);
    const { accountId } = await workspace.createAccount();
    const lease = await workspace.acquire(accountId);
    const key = { category: "session", keyId: "race" } as const;
    await workspace.writeAuthentication(lease, [{ ...key, serializedValue: "older" }]);
    // Hold the export on its first read, the schema version, while the owner still runs.
    const versionTable = `${admin.escapeIdentifier(testDatabaseSchema)}.schema_version`;
    await admin.query(`BEGIN; LOCK TABLE ${versionTable} IN ACCESS EXCLUSIVE MODE`);
    const destination = join(directory, "race.sqlite");
    const exporting = exportSqliteStorage(configuration, workspaceId, destination);
    exporting.catch(() => undefined);
    const deadline = Date.now() + 10_000;
    while (
      (await admin.query(
        "SELECT count(*)::int waiting FROM pg_locks WHERE relation=$1::regclass AND NOT granted",
        [`${testDatabaseSchema}.schema_version`],
      )).rows[0].waiting === 0
    )
    {
      assert.ok(Date.now() < deadline, "the export never reached the schema version");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await workspace.writeAuthentication(lease, [{ ...key, serializedValue: "newest" }]);
    await lease.release();
    await admin.query("COMMIT");
    await exporting;
    const copy = new Database(destination, { readonly: true, fileMustExist: true });
    try
    {
      assert.deepEqual(
        copy.prepare(
          "SELECT serialized_value value FROM authentication WHERE account_id=? AND category=? AND key_id=?",
        ).all(accountId, key.category, key.keyId),
        [{ value: "newest" }],
        "the file holds the last key the owner wrote",
      );
    }
    finally
    {
      copy.close();
    }
  }
  finally
  {
    await admin.end();
    await storage.close();
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});
