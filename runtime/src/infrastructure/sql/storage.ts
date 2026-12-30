import { GatewayIdentifierSchema } from "@digows/whatsapp-gateway-contracts";
import Database from "better-sqlite3";
import { Kysely, PostgresDialect, sql, SqliteDialect } from "kysely";
import { closeSync, constants, existsSync, fstatSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import pg from "pg";
import pino, { type Logger } from "pino";
import { z } from "zod";
import { AccountOwnedError, PrivateFileRequiredError } from "../../domain/errors.ts";
import { AccountLease } from "../../domain/gateway-store.ts";
import { SqlGatewayStore } from "./gateway-store.ts";
import type { GatewayTables } from "./tables.ts";

const SqliteConfigurationSchema = z.strictObject({
  engine: z.literal("sqlite"),
  filename: z.string().min(1),
  workspaceId: GatewayIdentifierSchema,
  mode: z.enum(["local", "cluster"]),
}).refine(value => value.mode === "local", "SQLite supports local mode only");
/** The schema every gateway table lives in when the configuration names none. */
export const defaultDatabaseSchema = "gateway";
/** A lowercase PostgreSQL identifier, so it can always be written as the same quoted identifier. */
export const DatabaseSchemaNameSchema = z.string().regex(
  /^[a-z_][a-z0-9_]{0,62}$/,
  "The database schema must be a lowercase identifier of at most 63 characters",
);
export const PostgresStorageConfigurationSchema = z.strictObject({
  engine: z.literal("postgresql"),
  url: z.string().min(1),
  mode: z.enum(["local", "cluster"]),
  schema: DatabaseSchemaNameSchema.optional(),
});
export const StorageConfigurationSchema = z.discriminatedUnion("engine", [
  SqliteConfigurationSchema,
  PostgresStorageConfigurationSchema,
]);
export type StorageConfiguration = z.infer<typeof StorageConfigurationSchema>;
export type StorageEngine = StorageConfiguration["engine"];
export type PostgresStorageConfiguration = z.infer<typeof PostgresStorageConfigurationSchema>;
export function databaseSchema(configuration: PostgresStorageConfiguration): string
{
  return configuration.schema ?? defaultDatabaseSchema;
}
export function quotedSchema(schema: string): string
{
  return `"${schema}"`;
}
/**
 * Puts the configured schema in a migration written for the default one. The default schema leaves the text exactly as
 * written. `gateway.workspace_id` is the setting that row-level security reads, not a schema, and is never rewritten.
 */
function migrationForSchema(migration: string, schema: string): string
{
  if (schema === defaultDatabaseSchema) return migration;
  return migration
    .replace(/\bCREATE SCHEMA gateway\b/g, `CREATE SCHEMA ${quotedSchema(schema)}`)
    .replace(/\bgateway\.(?!workspace_id\b)/g, `${quotedSchema(schema)}.`);
}
interface LockResult
{
  acquired: boolean;
}
interface HeldLockResult
{
  held: number;
}
/** How often an owner confirms on its lock connection that PostgreSQL still holds its account lock. */
const lockCheckIntervalMs = 5000;
interface ServerVersion
{
  server_version_num: string;
}
interface PostgresRole
{
  rolsuper: boolean;
  rolbypassrls: boolean;
}
interface RlsTable
{
  relname: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
}
interface WorkspacePolicy
{
  tablename: string;
  qual: string;
  with_check: string;
}
interface SqliteVersion
{
  version: string;
}
interface SqliteForeignKeys
{
  foreign_keys: number;
}
const tenantTables = [
  "account",
  "authentication",
  "operation",
  "event",
  "media",
  "pacing",
  "delivery",
  "command",
  "runtime",
  "desired_account",
  "public_event",
  "webhook_destination",
  "webhook_delivery",
  "stream_receipt",
  "stream_cursor",
  "message_snapshot",
];
export const schemaVersion = 11;
const previousSchemaVersion = 10;
type SqliteDatabase = InstanceType<typeof Database>;

export class GatewayStorage
{
  readonly database: Kysely<GatewayTables>;
  readonly engine: StorageEngine;
  private readonly sqlite: SqliteDatabase | undefined;
  private readonly leases = new Map<string, AccountLease | null>();
  private closing: Promise<void> | undefined;
  private readonly acquisitions = new Set<Promise<AccountLease>>();
  constructor(readonly configuration: StorageConfiguration, private readonly logger: Logger = pino())
  {
    this.engine = configuration.engine;
    if (configuration.engine === "postgresql")
    {
      this.sqlite = undefined;
      const pool = new pg.Pool({
        connectionString: configuration.url,
        max: 8,
        connectionTimeoutMillis: 5000,
        query_timeout: 10000,
        statement_timeout: 10000,
      });
      pool.on("error", () =>
      {
        this.logger.error({ event: "gateway_database_idle_connection_failed" });
      });
      this.database = new Kysely<GatewayTables>({ dialect: new PostgresDialect({ pool }) }).withSchema(
        databaseSchema(configuration),
      );
    }
    else
    {
      if (configuration.filename === ":memory:")
      {
        throw new Error("Durable SQLite storage requires a local file");
      }
      ensurePrivateFile(configuration.filename);
      const sqlite = new Database(configuration.filename, { timeout: 1000 });
      try
      {
        sqlite.pragma("foreign_keys = ON");
        sqlite.pragma("locking_mode = EXCLUSIVE");
        assertSqliteWorkspace(sqlite, configuration.workspaceId, false);
        sqlite.pragma("journal_mode = WAL");
        // Deleted rows are overwritten in the file, not only marked as free.
        sqlite.pragma("secure_delete = ON");
        // Retain the OS-backed exclusive file lock for this runtime's connection lifetime.
        sqlite.exec("BEGIN EXCLUSIVE; COMMIT;");
        this.database = new Kysely<GatewayTables>({ dialect: new SqliteDialect({ database: sqlite }) });
        this.sqlite = sqlite;
      }
      catch (error)
      {
        sqlite.close();
        throw error;
      }
    }
  }
  validateWorkspace(workspaceId: string): string
  {
    if (this.closing) throw new Error("Storage is closed");
    const canonical = GatewayIdentifierSchema.parse(workspaceId);
    if (this.configuration.engine === "sqlite" && canonical !== this.configuration.workspaceId)
    {
      throw new Error("SQLite storage belongs to a different workspace");
    }
    return canonical;
  }
  workspace(workspaceId: string): SqlGatewayStore
  {
    if (this.closing) throw new Error("Storage is closed");
    return new SqlGatewayStore(this, workspaceId);
  }
  async verify(): Promise<void>
  {
    if (this.configuration.engine === "postgresql")
    {
      const schema = databaseSchema(this.configuration);
      const version = (await sql<ServerVersion>`SHOW server_version_num`.execute(this.database)).rows[0];
      if (
        !version || Number(version.server_version_num) < 180000
        || Number(version.server_version_num) >= 190000
      ) throw new Error("Qualified PostgreSQL storage requires PostgreSQL 18");
      const role =
        (await sql<PostgresRole>`SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`
          .execute(this.database)).rows[0];
      if (!role || role.rolsuper || role.rolbypassrls)
      {
        throw new Error("Runtime storage role must enforce RLS without superuser/BYPASSRLS");
      }
      const rows = (await sql<
        RlsTable
      >`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=${schema} AND c.relkind='r'`
        .execute(this.database)).rows;
      if (
        !tenantTables.every(name =>
          rows.some(row => row.relname === name && row.relrowsecurity && row.relforcerowsecurity)
        )
      )
      {
        throw new Error(
          "Gateway schema requires forced workspace RLS on every tenant table; apply migrations",
        );
      }
      const policies = (await sql<
        WorkspacePolicy
      >`SELECT tablename,qual,with_check FROM pg_policies WHERE schemaname=${schema}`.execute(
        this.database,
      )).rows;
      const expected =
        "(workspace_id = (NULLIF(current_setting('gateway.workspace_id'::text, true), ''::text))::uuid)";
      if (
        !tenantTables.every(name =>
        {
          const actual = policies.filter(policy => policy.tablename === name);
          return actual.length === 1 && actual[0]?.qual === expected && actual[0]?.with_check === expected;
        })
      ) throw new Error("Gateway workspace RLS policies do not match the qualified schema");
    }
    else
    {
      const version =
        (await sql<SqliteVersion>`SELECT sqlite_version() version`.execute(this.database)).rows[0];
      if (!version || compareVersion(version.version, "3.35.0") < 0)
      {
        throw new Error("SQLite RETURNING capability requires version 3.35 or newer");
      }
      const foreignKeys = (await sql<SqliteForeignKeys>`PRAGMA foreign_keys`.execute(this.database)).rows[0];
      if (foreignKeys?.foreign_keys !== 1) throw new Error("SQLite foreign key enforcement is required");
      await sql`SELECT json_valid('[]')`.execute(this.database);
      if ((await sql`PRAGMA foreign_key_check`.execute(this.database)).rows.length)
      {
        throw new Error("SQLite foreign key integrity check failed");
      }
    }
    try
    {
      const versions = await this.database.selectFrom("schema_version").selectAll().execute();
      if (versions.length !== 1 || versions[0]?.version !== schemaVersion)
      {
        throw new Error("Unsupported gateway schema version; apply migrations explicitly");
      }
      // Verify actual required columns, not only a user-editable version marker.
      await this.database.selectFrom("account").select([
        "workspace_id",
        "id",
        "state",
        "generation",
        "native_jid",
        "qr",
        "expected_address",
        "pairing_code",
      ]).limit(0).execute();
      await this.database.selectFrom("authentication").select([
        "workspace_id",
        "account_id",
        "category",
        "key_id",
        "serialized_value",
      ]).limit(0).execute();
      await this.database.selectFrom("operation").select([
        "workspace_id",
        "account_id",
        "key",
        "digest",
        "native_ids",
        "accepted_parts",
        "state",
      ]).limit(0).execute();
      await this.database.selectFrom("event").select([
        "workspace_id",
        "account_id",
        "id",
        "message",
        "native",
        "kind",
        "error_name",
        "created_at",
      ]).limit(0).execute();
      await this.database.selectFrom("media").select(["workspace_id", "account_id", "source_id", "reference"])
        .limit(0).execute();
      await this.database.selectFrom("pacing").select([
        "workspace_id",
        "account_id",
        "next_send_at",
        "started_at",
        "last_active_at",
        "recent_times",
        "daily_date",
        "daily_count",
      ]).limit(0).execute();
      await this.database.selectFrom("delivery").select([
        "workspace_id",
        "account_id",
        "message_id",
        "status",
        "chat_address",
        "observed_at",
      ]).limit(0).execute();
      await this.database.selectFrom("command").select([
        "workspace_id",
        "account_id",
        "request_id",
        "sequence",
        "digest",
        "command",
        "state",
        "response",
        "failure",
        "retry_at",
        "claim_token",
        "generation",
        "created_at",
      ]).limit(0).execute();
      await this.database.selectFrom("runtime").select([
        "workspace_id",
        "id",
        "capacity",
        "draining",
        "expires_at",
      ]).limit(0).execute();
      await this.database.selectFrom("desired_account").select([
        "workspace_id",
        "account_id",
        "revision",
        "enabled",
        "assigned_runtime_id",
        "attempted_revision",
        "blocked_revision",
      ]).limit(0).execute();
      await this.database.selectFrom("public_event").select([
        "workspace_id",
        "account_id",
        "id",
        "sequence",
        "envelope",
        "created_at",
      ]).limit(0).execute();
      await this.database.selectFrom("webhook_destination").select([
        "workspace_id",
        "account_id",
        "id",
        "url",
        "secret",
        "enabled",
        "delivery_lifetime_ms",
      ]).limit(0).execute();
      await this.database.selectFrom("webhook_delivery").select([
        "workspace_id",
        "account_id",
        "destination_id",
        "event_id",
        "event_sequence",
        "body",
        "state",
        "attempts",
        "next_attempt_at",
        "expires_at",
        "terminal_at",
        "claim_token",
        "lease_until",
        "last_status",
        "failure",
      ]).limit(0).execute();
      await this.database.selectFrom("stream_receipt").select([
        "workspace_id",
        "account_id",
        "source_stream",
        "source_message_id",
        "digest",
        "receipt",
      ]).limit(0).execute();
      await this.database.selectFrom("stream_cursor").select([
        "workspace_id",
        "account_id",
        "stream_name",
        "kind",
        "position",
        "claim_token",
        "claimed_sequence",
        "lease_until",
      ]).limit(0).execute();
      await this.database.selectFrom("message_snapshot").select([
        "workspace_id",
        "account_id",
        "chat_address",
        "message_id",
        "sender_address",
        "position",
        "direction",
        "message",
        "native",
        "occurred_at",
        "observed_at",
        "timestamp_source",
        "edited",
        "deleted",
      ]).limit(0).execute();
    }
    catch (error)
    {
      throw new Error("Gateway schema is incompatible; apply the selected backend's migrations", {
        cause: error,
      });
    }
    if (this.sqlite && this.configuration.engine === "sqlite")
    {
      assertSqliteWorkspace(this.sqlite, this.configuration.workspaceId, true);
    }
  }
  /** Leaves no copy of erased rows in the SQLite write-ahead log. PostgreSQL manages its own log. */
  discardErasedLog(): void
  {
    this.sqlite?.pragma("wal_checkpoint(TRUNCATE)");
  }
  owns(lease: AccountLease): boolean
  {
    return lease.alive && this.leases.get(`${lease.workspaceId}:${lease.accountId}`) === lease;
  }
  async acquire(store: SqlGatewayStore, accountId: string, published = true): Promise<AccountLease>
  {
    if (this.closing) throw new Error("Storage is closed");
    this.validateWorkspace(store.workspaceId);
    const acquisition = this.acquireResource(store, accountId, published);
    this.acquisitions.add(acquisition);
    try
    {
      return await acquisition;
    }
    finally
    {
      this.acquisitions.delete(acquisition);
    }
  }
  private async acquireResource(
    store: SqlGatewayStore,
    accountId: string,
    published: boolean,
  ): Promise<AccountLease>
  {
    if (this.closing) throw new Error("Storage is closed");
    const identity = `${store.workspaceId}:${accountId}`;
    if (this.leases.has(identity)) throw new AccountOwnedError();
    this.leases.set(identity, null);
    let connection: pg.Client | undefined;
    let lease: AccountLease | undefined;
    let lost = false;
    let lockCheck: NodeJS.Timeout | undefined;
    try
    {
      if (this.configuration.engine === "postgresql")
      {
        connection = new pg.Client({
          connectionString: this.configuration.url,
          connectionTimeoutMillis: 5000,
          query_timeout: 10000,
          statement_timeout: 10000,
          // A connection that drops without a word would otherwise look alive while PostgreSQL frees the lock.
          keepAlive: true,
          keepAliveInitialDelayMillis: lockCheckIntervalMs,
        });
        const invalidate = (): void =>
        {
          clearInterval(lockCheck);
          lost = true;
          // Losing the lease closes the WhatsApp socket before the lock connection itself is given up.
          lease?.lose();
        };
        connection.on("error", invalidate);
        connection.on("end", invalidate);
        await connection.connect();
        if (
          !(await connection.query<LockResult>(
            "SELECT pg_try_advisory_lock(hashtextextended($1,0)) acquired",
            [identity],
          )).rows[0]?.acquired
        ) throw new AccountOwnedError();
      }
      const generation = await store.advanceGeneration(accountId, published);
      if (lost || this.closing) throw new Error("Account ownership lost during acquisition");
      const resource = connection;
      lease = new AccountLease(store.workspaceId, accountId, generation, async () =>
      {
        clearInterval(lockCheck);
        try
        {
          await resource?.end();
        }
        finally
        {
          if (this.leases.get(identity) === lease) this.leases.delete(identity);
        }
      });
      this.leases.set(identity, lease);
      if (resource) lockCheck = this.checkLock(resource, lease);
      return lease;
    }
    catch (error)
    {
      try
      {
        await connection?.end();
      }
      finally
      {
        this.leases.delete(identity);
      }
      throw error;
    }
  }
  /**
   * Confirms every few seconds, on the lock connection itself, that PostgreSQL still holds the account lock. A check
   * that fails or does not answer in time loses the lease first, which closes the WhatsApp socket, and only then ends
   * the lock connection.
   */
  private checkLock(connection: pg.Client, lease: AccountLease): NodeJS.Timeout
  {
    let checking = false;
    const timer = setInterval(() =>
    {
      if (checking || !lease.alive) return;
      checking = true;
      let timeout: NodeJS.Timeout | undefined;
      const unanswered = new Promise<never>((_resolve, reject) =>
      {
        timeout = setTimeout(
          () => reject(new Error("Account lock check did not answer")),
          lockCheckIntervalMs,
        );
      });
      void Promise.race([
        connection.query<HeldLockResult>(
          "SELECT count(*)::int held FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid() AND granted",
        ),
        unanswered,
      ]).then(result =>
      {
        if ((result.rows[0]?.held ?? 0) === 0) throw new Error("Account lock is no longer held");
      }).catch(() =>
      {
        clearInterval(timer);
        if (!lease.alive) return;
        this.logger.error({
          event: "gateway_account_lock_lost",
          workspaceId: lease.workspaceId,
          accountId: lease.accountId,
        });
        lease.lose();
        void connection.end().catch(() => undefined);
      }).finally(() =>
      {
        clearTimeout(timeout);
        checking = false;
      });
    }, lockCheckIntervalMs);
    timer.unref();
    return timer;
  }
  async close(): Promise<void>
  {
    this.closing ??= (async () =>
    {
      await Promise.allSettled([...this.acquisitions]);
      const results = await Promise.allSettled([...this.leases.values()].map(async lease =>
      {
        lease?.lose();
        await lease?.release();
      }));
      await this.database.destroy();
      const failures = results.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures, "Storage ownership cleanup failed");
    })();
    await this.closing;
  }
}
export async function openGatewayStorage(input: unknown, logger: Logger = pino()): Promise<GatewayStorage>
{
  const storage = new GatewayStorage(StorageConfigurationSchema.parse(input), logger);
  try
  {
    await storage.verify();
    return storage;
  }
  catch (error)
  {
    await storage.close();
    throw error;
  }
}
export async function migrateGatewayStorage(input: unknown): Promise<void>
{
  const configuration = StorageConfigurationSchema.parse(input);
  if (configuration.engine === "sqlite")
  {
    if (configuration.filename === ":memory:")
    {
      throw new Error("Durable SQLite storage requires a local file");
    }
    ensurePrivateFile(configuration.filename);
    const database = new Database(configuration.filename, { timeout: 1000 });
    try
    {
      database.pragma("foreign_keys = ON");
      database.pragma("locking_mode = EXCLUSIVE");
      assertSqliteWorkspace(database, configuration.workspaceId, false);
      const exists = database.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'",
      ).get();
      if (!exists)
      {
        database.exec(
          await readFile(new URL("../../../migrations/sqlite/001_gateway_core.sql", import.meta.url), "utf8"),
        );
      }
      const current: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(2) }).safeParse(current).success)
      {
        database.exec(
          await readFile(
            new URL("../../../migrations/sqlite/002_command_ingress.sql", import.meta.url),
            "utf8",
          ),
        );
      }
      const placementVersion: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(3) }).safeParse(placementVersion).success)
      {
        database.exec(
          await readFile(
            new URL("../../../migrations/sqlite/003_runtime_placement.sql", import.meta.url),
            "utf8",
          ),
        );
      }
      const eventsVersion: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(4) }).safeParse(eventsVersion).success)
      {
        database.exec(
          await readFile(
            new URL("../../../migrations/sqlite/004_public_events.sql", import.meta.url),
            "utf8",
          ),
        );
      }
      const webhookVersion: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(5) }).safeParse(webhookVersion).success)
      {
        database.exec(
          await readFile(
            new URL("../../../migrations/sqlite/005_webhook_outbox.sql", import.meta.url),
            "utf8",
          ),
        );
      }
      const streamsVersion: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(6) }).safeParse(streamsVersion).success)
      {
        database.exec(
          await readFile(
            new URL("../../../migrations/sqlite/006_redis_streams.sql", import.meta.url),
            "utf8",
          ),
        );
      }
      const historyVersion: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(7) }).safeParse(historyVersion).success)
      {
        database.exec(
          await readFile(
            new URL("../../../migrations/sqlite/007_message_history.sql", import.meta.url),
            "utf8",
          ),
        );
      }
      const workspaceVersion: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(8) }).safeParse(workspaceVersion).success)
      {
        const migration = await readFile(
          new URL("../../../migrations/sqlite/008_workspace_binding.sql", import.meta.url),
          "utf8",
        );
        database.transaction(() =>
        {
          database.exec(migration);
          database.prepare("INSERT INTO workspace_binding(singleton,workspace_id) VALUES (1,?)")
            .run(configuration.workspaceId);
        })();
      }
      const registrationVersion: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(9) }).safeParse(registrationVersion).success)
      {
        const migration = await readFile(
          new URL("../../../migrations/sqlite/009_account_registration.sql", import.meta.url),
          "utf8",
        );
        database.transaction(() => database.exec(migration))();
      }
      const refusalVersion: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(10) }).safeParse(refusalVersion).success)
      {
        const migration = await readFile(
          new URL("../../../migrations/sqlite/010_daily_limit_refusal.sql", import.meta.url),
          "utf8",
        );
        database.transaction(() => database.exec(migration))();
      }
      const row: unknown = database.prepare("SELECT version FROM schema_version").get();
      if (z.object({ version: z.literal(schemaVersion) }).safeParse(row).success === false)
      {
        throw new Error("Unsupported SQLite schema version");
      }
      assertSqliteWorkspace(database, configuration.workspaceId, true);
      cleanErasedData(database);
    }
    finally
    {
      database.close();
    }
    return;
  }
  const schema = databaseSchema(configuration);
  const versionTable = `${quotedSchema(schema)}.schema_version`;
  const migration = async (name: string): Promise<string> =>
    migrationForSchema(
      await readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"),
      schema,
    );
  const connection = new pg.Client({ connectionString: configuration.url });
  try
  {
    await connection.connect();
    await connection.query("SELECT pg_advisory_lock(hashtextextended('gateway:migrations',0))");
    const existing = await connection.query("SELECT to_regclass($1) existing", [
      `${quotedSchema(schema)}.account`,
    ]);
    if (!existing.rows[0]?.existing)
    {
      await connection.query(
        await migration("001_gateway_core.sql"),
      );
    }
    const marker = await connection.query("SELECT to_regclass($1) existing", [versionTable]);
    if (!marker.rows[0]?.existing)
    {
      await connection.query(
        await migration("002_storage_version.sql"),
      );
    }
    const current = await connection.query(`SELECT version FROM ${versionTable}`);
    if (current.rows.length === 1 && current.rows[0]?.version === 2)
    {
      await connection.query(
        await migration("003_command_ingress.sql"),
      );
    }
    const placementVersion = await connection.query(`SELECT version FROM ${versionTable}`);
    if (placementVersion.rows.length === 1 && placementVersion.rows[0]?.version === 3)
    {
      await connection.query(
        await migration("004_runtime_placement.sql"),
      );
    }
    const eventsVersion = await connection.query(`SELECT version FROM ${versionTable}`);
    if (eventsVersion.rows.length === 1 && eventsVersion.rows[0]?.version === 4)
    {
      await connection.query(
        await migration("005_public_events.sql"),
      );
    }
    const webhookVersion = await connection.query(`SELECT version FROM ${versionTable}`);
    if (webhookVersion.rows.length === 1 && webhookVersion.rows[0]?.version === 5)
    {
      await connection.query(
        await migration("006_webhook_outbox.sql"),
      );
    }
    const streamsVersion = await connection.query(`SELECT version FROM ${versionTable}`);
    if (streamsVersion.rows.length === 1 && streamsVersion.rows[0]?.version === 6)
    {
      await connection.query(
        await migration("007_redis_streams.sql"),
      );
    }
    const historyVersion = await connection.query(`SELECT version FROM ${versionTable}`);
    if (historyVersion.rows.length === 1 && historyVersion.rows[0]?.version === 7)
    {
      await connection.query(
        await migration("008_message_history.sql"),
      );
    }
    const workspaceVersion = await connection.query(`SELECT version FROM ${versionTable}`);
    if (workspaceVersion.rows.length === 1 && workspaceVersion.rows[0]?.version === 8)
    {
      await connection.query(
        await migration("009_workspace_storage.sql"),
      );
    }
    const registrationVersion = await connection.query(`SELECT version FROM ${versionTable}`);
    if (registrationVersion.rows.length === 1 && registrationVersion.rows[0]?.version === 9)
    {
      await connection.query(
        await migration("010_account_registration.sql"),
      );
    }
    const refusalVersion = await connection.query(`SELECT version FROM ${versionTable}`);
    if (refusalVersion.rows.length === 1 && refusalVersion.rows[0]?.version === 10)
    {
      await connection.query(
        await migration("011_daily_limit_refusal.sql"),
      );
    }
    const version = await connection.query(`SELECT version FROM ${versionTable}`);
    if (version.rows.length !== 1 || version.rows[0]?.version !== schemaVersion)
    {
      throw new Error("Unsupported PostgreSQL schema version");
    }
  }
  finally
  {
    await connection.end();
  }
}
/**
 * Returns the storage from this version's schema to the previous one, for a gateway of the previous version to start on
 * it. Storage already on the previous schema is left as it is, and any other version is refused.
 */
export async function revertGatewayStorage(input: unknown): Promise<void>
{
  const configuration = StorageConfigurationSchema.parse(input);
  if (configuration.engine === "sqlite")
  {
    if (!existsSync(configuration.filename)) throw new Error("SQLite storage to revert does not exist");
    ensurePrivateFile(configuration.filename);
    const migration = await readFile(
      new URL("../../../migrations/down/sqlite/010_daily_limit_refusal.sql", import.meta.url),
      "utf8",
    );
    const database = new Database(configuration.filename, { timeout: 1000 });
    try
    {
      database.pragma("foreign_keys = ON");
      database.pragma("locking_mode = EXCLUSIVE");
      assertSqliteWorkspace(database, configuration.workspaceId, true);
      database.transaction(() =>
      {
        if (needsRevert(database.prepare("SELECT version FROM schema_version").all()))
        {
          database.exec(migration);
        }
      })();
    }
    finally
    {
      database.close();
    }
    return;
  }
  const schema = databaseSchema(configuration);
  const connection = new pg.Client({ connectionString: configuration.url });
  try
  {
    await connection.connect();
    await connection.query("SELECT pg_advisory_lock(hashtextextended('gateway:migrations',0))");
    if (
      needsRevert((await connection.query(`SELECT version FROM ${quotedSchema(schema)}.schema_version`)).rows)
    )
    {
      await connection.query(
        migrationForSchema(
          await readFile(
            new URL("../../../migrations/down/011_daily_limit_refusal.sql", import.meta.url),
            "utf8",
          ),
          schema,
        ),
      );
    }
  }
  finally
  {
    await connection.end();
  }
}
/** Rewrites the file once, without what was deleted before deletions overwrote it. `user_version` records it was done. */
function cleanErasedData(database: SqliteDatabase): void
{
  if (database.pragma("user_version", { simple: true }) !== 0) return;
  database.exec("VACUUM");
  database.pragma("user_version = 1");
  database.pragma("wal_checkpoint(TRUNCATE)");
}
function needsRevert(rows: unknown): boolean
{
  const versions = z.array(z.object({
    version: z.union([z.literal(schemaVersion), z.literal(previousSchemaVersion)]),
  })).length(1).safeParse(rows);
  if (!versions.success) throw new Error("Unsupported gateway schema version; nothing was reverted");
  return versions.data[0]?.version === schemaVersion;
}
function assertSqliteWorkspace(database: SqliteDatabase, workspaceId: string, requireBinding: boolean): void
{
  const bindingTable = database.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_binding'",
  ).get();
  if (bindingTable)
  {
    const rows: unknown = database.prepare("SELECT singleton,workspace_id FROM workspace_binding").all();
    const bindings = z.array(z.object({ singleton: z.literal(1), workspace_id: GatewayIdentifierSchema }))
      .length(1).safeParse(rows);
    if (!bindings.success || bindings.data[0]?.workspace_id !== workspaceId)
    {
      throw new Error("SQLite file belongs to a different workspace or has invalid workspace metadata");
    }
  }
  else if (requireBinding)
  {
    throw new Error("SQLite workspace binding is missing; apply migrations explicitly");
  }
  for (const table of tenantTables)
  {
    if (!database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table))
    {
      continue;
    }
    if (database.prepare(`SELECT 1 FROM "${table}" WHERE workspace_id<>? LIMIT 1`).get(workspaceId))
    {
      throw new Error(
        "SQLite file contains data for a different workspace; no automatic conversion is supported",
      );
    }
  }
}
function compareVersion(left: string, right: string): number
{
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < 3; index++)
  {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

function ensurePrivateFile(filename: string): void
{
  const descriptor = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try
  {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || (metadata.mode & 0o077) !== 0)
    {
      throw new PrivateFileRequiredError((metadata.mode & 0o777).toString(8));
    }
  }
  finally
  {
    closeSync(descriptor);
  }
}
