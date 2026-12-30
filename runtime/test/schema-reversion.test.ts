import { GatewayCloudEventSchema } from "@digows/whatsapp-gateway-contracts";
import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { SqlCommandInbox } from "../src/infrastructure/sql/command-inbox.ts";
import { SqlGatewayEventLog } from "../src/infrastructure/sql/event-log.ts";
import {
  migrateGatewayStorage,
  openGatewayStorage,
  revertGatewayStorage,
  type StorageConfiguration,
} from "../src/infrastructure/sql/storage.ts";
import { SqlWebhookOutbox } from "../src/infrastructure/sql/webhook-outbox.ts";
import { testDatabaseSchema, testSchemaSetting } from "./support/database-schema.ts";

const temporaryRoot = process.env["TMPDIR"];
const postgresUrl = process.env["GATEWAY_TEST_DATABASE_URL"];
const adminUrl = process.env["GATEWAY_TEST_ADMIN_DATABASE_URL"];
if (!temporaryRoot || !postgresUrl || !adminUrl)
{
  throw new Error("Explicit isolated storage fixtures required");
}
const executeProcess = promisify(execFile);
const compiledCli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

interface Reversible
{
  readonly configuration: StorageConfiguration;
  /** Runs one statement outside the gateway and returns its rows. */
  query(statement: string): Promise<readonly unknown[]>;
  close(): Promise<void>;
}
async function sqliteStorage(directory: string, workspaceId: string): Promise<Reversible>
{
  const filename = join(directory, `${workspaceId}.sqlite`);
  const configuration: StorageConfiguration = { engine: "sqlite", mode: "local", workspaceId, filename };
  await migrateGatewayStorage(configuration);
  return {
    configuration,
    async query(statement)
    {
      const database = new Database(filename);
      try
      {
        const prepared = database.prepare(statement);
        return prepared.reader ? prepared.all() : [prepared.run()];
      }
      finally
      {
        database.close();
      }
    },
    async close()
    {},
  };
}
/** A database of its own, whose tables belong to a role that forced RLS applies to. */
async function postgresStorage(): Promise<Reversible>
{
  const name = "gateway_revert_" + randomUUID().replaceAll("-", "");
  const isolated = (base: string): string =>
  {
    const url = new URL(base);
    url.pathname = "/" + name;
    return url.toString();
  };
  const admin = new pg.Client({ connectionString: adminUrl! });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await migrateGatewayStorage({
    engine: "postgresql",
    url: isolated(adminUrl!),
    mode: "cluster",
    ...testSchemaSetting,
  });
  const connection = new pg.Client({ connectionString: isolated(adminUrl!) });
  await connection.connect();
  const role = connection.escapeIdentifier(decodeURIComponent(new URL(postgresUrl!).username));
  const tables = await connection.query("SELECT tablename FROM pg_tables WHERE schemaname=$1", [
    testDatabaseSchema,
  ]);
  await connection.query(`ALTER SCHEMA ${connection.escapeIdentifier(testDatabaseSchema)} OWNER TO ${role}`);
  for (const { tablename } of tables.rows)
  {
    await connection.query(
      `ALTER TABLE ${connection.escapeIdentifier(testDatabaseSchema)}.${
        connection.escapeIdentifier(tablename)
      } OWNER TO ${role}`,
    );
  }
  await connection.query(`SET search_path TO ${connection.escapeIdentifier(testDatabaseSchema)}`);
  return {
    configuration: {
      engine: "postgresql",
      url: isolated(postgresUrl!),
      mode: "cluster",
      ...testSchemaSetting,
    },
    query: async statement => (await connection.query(statement)).rows,
    async close()
    {
      await connection.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

for (const engine of ["sqlite", "postgresql"] as const)
{
  test(`${engine} storage with a refused send returns to the previous schema, readable by 4.5, and comes back`, async () =>
  {
    const directory = await mkdtemp(join(temporaryRoot, "gateway-revert-"));
    const workspaceId = randomUUID();
    const reversible = engine === "sqlite"
      ? await sqliteStorage(directory, workspaceId)
      : await postgresStorage();
    const { configuration, query } = reversible;
    try
    {
      let storage = await openGatewayStorage(configuration);
      let store = storage.workspace(workspaceId);
      const { accountId } = await store.createAccount();
      const destination = {
        workspaceId,
        accountId,
        id: randomUUID(),
        url: "http://127.0.0.1:1/not-contacted",
        secret: randomBytes(32).toString("hex"),
        enabled: true,
      };
      await new SqlWebhookOutbox(store).configure(destination);
      const identity = { apiVersion: "1" as const, workspaceId, accountId };
      const lookup = () => ({
        ...identity,
        requestId: randomUUID(),
        type: "contact.lookup" as const,
        address: "+442079460000",
      });
      const lease = await store.acquire(accountId);
      const inbox = new SqlCommandInbox(store);
      const [refused, failed, waiting] = [lookup(), lookup(), lookup()];
      for (const command of [refused, failed, waiting]) await inbox.submit(command);
      const first = await inbox.claim(lease);
      assert.ok(first);
      await inbox.refuse(lease, first, new Date("2026-12-30T00:00:00.000Z"));
      const second = await inbox.claim(lease);
      assert.ok(second);
      await inbox.fail(lease, second, "EXECUTION_FAILED");
      const before = await new SqlGatewayEventLog(store).after(accountId, 0, 100);
      assert.equal(before.filter(event => JSON.stringify(event).includes("DAILY_LIMIT")).length, 1);
      await lease.release();
      await storage.close();

      await revertGatewayStorage(configuration);
      // Once more changes nothing: the step that runs it may be repeated.
      await revertGatewayStorage(configuration);

      assert.deepEqual(await query("SELECT version FROM schema_version"), [{ version: 10 }]);
      await assert.rejects(query("SELECT retry_at FROM command"), /retry_at/);
      const stored = [
        ...await query("SELECT envelope AS value FROM public_event ORDER BY sequence"),
        ...await query("SELECT body AS value FROM webhook_delivery ORDER BY event_sequence"),
      ] as { readonly value: unknown }[];
      const events = stored.map(({ value }) =>
        typeof value === "string" ? JSON.parse(value) as unknown : value
      );
      const expected = before.map(event =>
        event.type === "com.digows.whatsapp.command.updated.v1" && event.data.failure === "DAILY_LIMIT"
          ? { ...event, data: { ...event.data, failure: "EXECUTION_FAILED", retryAt: undefined } }
          : event
      ).map(event => JSON.parse(JSON.stringify(event)) as unknown);
      // The webhook was configured after the first event.
      assert.deepEqual(events, [...expected, ...expected.slice(1)]);
      for (const event of events) GatewayCloudEventSchema.parse(event);
      if (engine === "postgresql")
      {
        assert.deepEqual(
          await query(
            `SELECT count(*)::int AS open FROM pg_class c JOIN pg_policies p ON p.tablename=c.relname WHERE p.schemaname='${testDatabaseSchema}' AND c.relkind='r' AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
          ),
          [{ open: 0 }],
        );
      }
      await assert.rejects(openGatewayStorage(configuration), /schema/i);

      await migrateGatewayStorage(configuration);
      storage = await openGatewayStorage(configuration);
      store = storage.workspace(workspaceId);
      try
      {
        const again = new SqlCommandInbox(store);
        assert.equal((await again.result(accountId, refused.requestId)).failure, "EXECUTION_FAILED");
        assert.equal((await again.result(accountId, failed.requestId)).failure, "EXECUTION_FAILED");
        const successor = await store.acquire(accountId);
        assert.equal((await again.claim(successor))?.command.requestId, waiting.requestId);
        await successor.release();
      }
      finally
      {
        await storage.close();
      }
    }
    finally
    {
      await reversible.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test(`${engine} reverting refuses another schema version and changes nothing`, async () =>
  {
    const directory = await mkdtemp(join(temporaryRoot, "gateway-revert-refused-"));
    const reversible = engine === "sqlite"
      ? await sqliteStorage(directory, randomUUID())
      : await postgresStorage();
    try
    {
      for (const version of [9, 12])
      {
        await reversible.query(`UPDATE schema_version SET version=${version}`);
        await assert.rejects(revertGatewayStorage(reversible.configuration), /nothing was reverted/);
        assert.deepEqual(await reversible.query("SELECT version FROM schema_version"), [{ version }]);
        assert.deepEqual(await reversible.query("SELECT retry_at FROM command"), []);
      }
    }
    finally
    {
      await reversible.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

test("migrate-down reverts every configured workspace file, can be repeated and creates none", async () =>
{
  const directory = await mkdtemp(join(temporaryRoot, "gateway-revert-cli-"));
  const workspaceIds = [randomUUID(), randomUUID()];
  const operator = async (name: string, ids: readonly string[]): Promise<string> =>
  {
    const filename = join(directory, name);
    await writeFile(
      filename,
      JSON.stringify({
        storage: { engine: "sqlite", mode: "local", directory },
        workspaces: ids.map(workspaceId => ({ workspaceId, accounts: [] })),
        principals: [],
        http: { enabled: false },
      }),
      { mode: 0o600 },
    );
    return filename;
  };
  const run = (command: string, configuration: string) =>
    executeProcess(process.execPath, [compiledCli, command, "--config", configuration]);
  const versions = () =>
    workspaceIds.map(workspaceId =>
    {
      const database = new Database(join(directory, `${workspaceId}.sqlite`), { readonly: true });
      try
      {
        return database.prepare("SELECT version FROM schema_version").pluck().get();
      }
      finally
      {
        database.close();
      }
    });
  try
  {
    const configuration = await operator("operator.json", workspaceIds);
    await run("migrate", configuration);
    for (let attempt = 0; attempt < 2; attempt++)
    {
      assert.match((await run("migrate-down", configuration)).stdout, /storage_reversion_completed/);
      assert.deepEqual(versions(), [10, 10]);
    }
    await assert.rejects(run("verify-storage", configuration));
    await run("migrate", configuration);
    assert.deepEqual(versions(), [11, 11]);
    const missing = randomUUID();
    await assert.rejects(run("migrate-down", await operator("missing.json", [missing])));
    assert.equal(existsSync(join(directory, `${missing}.sqlite`)), false);
  }
  finally
  {
    await rm(directory, { recursive: true, force: true });
  }
});
