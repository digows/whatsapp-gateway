import { S3Client } from "@aws-sdk/client-s3";
import { gatewayStreamNames, outboundMessageDigest } from "@digows/whatsapp-gateway-contracts";
import { BufferJSON, initAuthCreds } from "baileys";
import Database from "better-sqlite3";
import { sql } from "kysely";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import {
  type AddressInfo,
  connect as connectSocket,
  createServer as createSocketServer,
  type Socket,
} from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import pino from "pino";
import { createClient } from "redis";
import { GatewayHttpClient } from "../../packages/chat-adapter/src/index.ts";
import { AccountRemoval } from "../src/application/account-removal.ts";
import { GatewayCommandIngress } from "../src/application/command-ingress.ts";
import { migrateGatewayRuntimeStorage } from "../src/application/configuration/storage-configuration.ts";
import { Gateway, type GatewayConnectionFactory } from "../src/application/gateway.ts";
import { GatewayRuntime } from "../src/application/runtime.ts";
import { GatewayPrincipal } from "../src/domain/authorization.ts";
import { GatewayConflictError } from "../src/domain/errors.ts";
import { BaileysConnection } from "../src/infrastructure/baileys/baileys-connection.ts";
import { GatewayHttpTransport } from "../src/infrastructure/http/transport.ts";
import { GatewayRedisTransport } from "../src/infrastructure/redis/transport.ts";
import { S3MediaRepository } from "../src/infrastructure/s3/media-storage.ts";
import { SqlCommandInbox } from "../src/infrastructure/sql/command-inbox.ts";
import { SqlFleetStore } from "../src/infrastructure/sql/fleet-store.ts";
import type { SqlGatewayStore } from "../src/infrastructure/sql/gateway-store.ts";
import { SqlRedisStreamStore } from "../src/infrastructure/sql/redis-stream-store.ts";
import {
  type GatewayStorage,
  migrateGatewayStorage,
  openGatewayStorage,
  type StorageConfiguration,
} from "../src/infrastructure/sql/storage.ts";
import { SqlWebhookOutbox } from "../src/infrastructure/sql/webhook-outbox.ts";
import { ControlledConnection } from "./support/controlled-connection.ts";
import { testDatabaseSchema, testSchemaSetting } from "./support/database-schema.ts";
import { NativeSocketFixture } from "./support/native-socket.ts";

const temporaryRoot = process.env["TMPDIR"];
const postgresUrl = process.env["GATEWAY_TEST_DATABASE_URL"];
const redisUrl = process.env["GATEWAY_TEST_REDIS_URL"];
if (!temporaryRoot || !postgresUrl || !redisUrl) throw new Error("Explicit isolated fixtures required");
const engines = ["sqlite", "postgresql"] as const;
const silent = pino({ level: "silent" });
const privateText = "PRIVATE-TEXT-OF-THE-ACCOUNT";

interface Workspace
{
  readonly workspaceId: string;
  readonly storage: GatewayStorage;
  readonly store: SqlGatewayStore;
  readonly fleet: SqlFleetStore;
  readonly filename: string;
  close(): Promise<void>;
}
async function openWorkspace(engine: typeof engines[number]): Promise<Workspace>
{
  const directory = await mkdtemp(join(temporaryRoot!, "gateway-removal-"));
  const workspaceId = randomUUID();
  const filename = join(directory, "removal.sqlite");
  const configuration: StorageConfiguration = engine === "sqlite"
    ? { engine, workspaceId, filename, mode: "local" }
    : { engine, url: postgresUrl!, mode: "cluster", ...testSchemaSetting };
  await migrateGatewayStorage(configuration);
  const storage = await openGatewayStorage(configuration);
  const store = storage.workspace(workspaceId);
  return {
    workspaceId,
    storage,
    store,
    fleet: new SqlFleetStore(store),
    filename,
    async close()
    {
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
function sendCommand(workspaceId: string, accountId: string, key: string, text = "queued")
{
  return {
    apiVersion: "1" as const,
    workspaceId,
    accountId,
    requestId: randomUUID(),
    type: "send" as const,
    message: {
      channel: "WHATSAPP" as const,
      contentKind: "TEXT" as const,
      senderAddress: "100@s.whatsapp.net",
      recipientAddress: "200@s.whatsapp.net",
      idempotencyKey: key,
      text,
    },
  };
}
function desired(workspaceId: string, accountId: string, expectedRevision: number, enabled: boolean)
{
  return { apiVersion: "1" as const, workspaceId, accountId, expectedRevision, enabled };
}
/** Every table with rows of an account, read from the database itself so that a new table cannot be forgotten. */
async function accountTables(workspace: Workspace): Promise<readonly string[]>
{
  return workspace.store.transaction(async transaction =>
  {
    const found = workspace.storage.engine === "sqlite"
      ? await sql<
        { name: string }
      >`SELECT m.name AS name FROM sqlite_master m JOIN pragma_table_info(m.name) c
          WHERE m.type='table' AND c.name='account_id' ORDER BY m.name`.execute(transaction)
      : await sql<{ name: string }>`SELECT table_name AS name FROM information_schema.columns
          WHERE table_schema=${testDatabaseSchema} AND column_name='account_id' ORDER BY table_name`.execute(
        transaction,
      );
    return found.rows.map(row => row.name);
  });
}
async function rowsOf(workspace: Workspace, accountId: string): Promise<Record<string, readonly unknown[]>>
{
  const rows: Record<string, readonly unknown[]> = {};
  for (const table of await accountTables(workspace))
  {
    rows[table] = await workspace.store.transaction(async transaction =>
      (await sql`SELECT * FROM ${
        sql.table(workspace.storage.engine === "sqlite" ? table : `${testDatabaseSchema}.${table}`)
      } WHERE workspace_id=${workspace.workspaceId}
        AND account_id=${accountId}`.execute(transaction)).rows
    );
  }
  rows["account"] = await workspace.store.transaction(async transaction =>
    transaction.selectFrom("account").selectAll().where("workspace_id", "=", workspace.workspaceId)
      .where("id", "=", accountId).execute()
  );
  return rows;
}
/** An account that is off, with at least one row in every table. */
async function populatedAccount(workspace: Workspace, paired = true): Promise<string>
{
  const { store, workspaceId } = workspace;
  const accountId = randomUUID();
  await store.createAccount(accountId);
  const scope = { workspace_id: workspaceId, account_id: accountId };
  const now = new Date().toISOString();
  await new SqlWebhookOutbox(store).configure({
    workspaceId,
    accountId,
    id: randomUUID(),
    url: "http://127.0.0.1:1/not-contacted",
    secret: randomBytes(32).toString("hex"),
    enabled: true,
  });
  await workspace.fleet.setDesired(desired(workspaceId, accountId, 0, true));
  await new SqlCommandInbox(store).submit(sendCommand(workspaceId, accountId, "queued", privateText));
  await workspace.fleet.setDesired(desired(workspaceId, accountId, 1, false));
  await new SqlRedisStreamStore(store).register(
    accountId,
    gatewayStreamNames("rows", { workspaceId, accountId }),
  );
  await store.transaction(async transaction =>
  {
    await transaction.insertInto("authentication").values({
      ...scope,
      category: "credentials",
      key_id: "default",
      serialized_value: JSON.stringify(
        { ...initAuthCreds(), ...(paired ? { account: {}, me: { id: "100@s.whatsapp.net" } } : {}) },
        BufferJSON.replacer,
      ),
    }).execute();
    await transaction.insertInto("event").values({
      ...scope,
      id: "event",
      message: JSON.stringify({ text: privateText }),
      native: privateText,
      error_name: null,
      created_at: now,
    }).execute();
    await transaction.insertInto("media").values({ ...scope, source_id: "source", reference: "{}" })
      .execute();
    await transaction.insertInto("delivery").values({
      ...scope,
      message_id: "message",
      status: "READ",
      chat_address: "200@s.whatsapp.net",
      observed_at: now,
    }).execute();
    await transaction.insertInto("stream_receipt").values({
      ...scope,
      source_stream: "rows",
      source_message_id: "1-0",
      digest: "0".repeat(64),
      receipt: "{}",
    }).execute();
    await transaction.insertInto("message_snapshot").values({
      ...scope,
      chat_address: "200@s.whatsapp.net",
      message_id: "message",
      sender_address: "200@s.whatsapp.net",
      position: 1,
      direction: "INBOUND",
      message: JSON.stringify({ text: privateText }),
      native: null,
      occurred_at: now,
      observed_at: now,
      timestamp_source: "PROVIDER",
      edited: 0,
      deleted: 0,
    }).execute();
  });
  for (const [table, rows] of Object.entries(await rowsOf(workspace, accountId)))
  {
    assert.ok(rows.length > 0, `the fixture has no row in ${table}`);
  }
  return accountId;
}
/** The two S3 operations that a removal uses, over real AWS SDK requests; a listing returns two keys at a time. */
class ObjectStore
{
  readonly keys = new Set<string>();
  readonly deleted: string[] = [];
  failAfter = Number.POSITIVE_INFINITY;
  private readonly server = createServer((request, response) =>
  {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET")
    {
      const found = [...this.keys].filter(key => key.startsWith(url.searchParams.get("prefix") ?? "")).sort();
      const contents = found.slice(0, 2).map(key => `<Contents><Key>${key}</Key></Contents>`).join("");
      response.writeHead(200, { "content-type": "application/xml" });
      response.end(
        `<ListBucketResult><IsTruncated>${found.length > 2}</IsTruncated>${contents}</ListBucketResult>`,
      );
      return;
    }
    if (request.method !== "DELETE" || this.deleted.length >= this.failAfter)
    {
      response.writeHead(403).end();
      return;
    }
    const key = decodeURIComponent(url.pathname).replace("/bucket/", "");
    this.keys.delete(key);
    this.deleted.push(key);
    response.writeHead(204).end();
  });
  private client!: S3Client;
  repository!: S3MediaRepository;
  async start(): Promise<this>
  {
    await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
    this.client = new S3Client({
      region: "auto",
      endpoint: `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`,
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    });
    this.repository = new S3MediaRepository(this.client, "bucket");
    return this;
  }
  async close(): Promise<void>
  {
    this.client.destroy();
    await new Promise(resolve => this.server.close(resolve));
  }
}
/** A way to the test's Redis that can be cut, as when Redis goes down, and opened again. */
class RedisPath
{
  private readonly sockets = new Set<Socket>();
  private readonly target = new URL(redisUrl!);
  private open = true;
  private readonly server = createSocketServer(socket =>
  {
    if (!this.open)
    {
      socket.destroy();
      return;
    }
    const upstream = connectSocket(Number(this.target.port || 6379), this.target.hostname);
    for (const [one, other] of [[socket, upstream], [upstream, socket]] as const)
    {
      this.sockets.add(one);
      one.on("error", () => undefined);
      one.on("close", () =>
      {
        this.sockets.delete(one);
        other.destroy();
      });
      one.pipe(other);
    }
  });
  async start(): Promise<string>
  {
    await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
    const url = new URL(this.target);
    url.hostname = "127.0.0.1";
    url.port = String((this.server.address() as AddressInfo).port);
    return url.toString();
  }
  cut(): void
  {
    this.open = false;
    for (const socket of this.sockets) socket.destroy();
  }
  restore(): void
  {
    this.open = true;
  }
  async close(): Promise<void>
  {
    this.cut();
    await new Promise(resolve => this.server.close(resolve));
  }
}
const noStreams = { publishedStreams: () => [], removeAccount: async () => undefined };
function removalOf(
  workspace: Workspace,
  connect: GatewayConnectionFactory = () => new ControlledConnection(),
  configured: readonly string[] = [],
)
{
  return new AccountRemoval(
    workspace.store,
    workspace.fleet,
    connect,
    noStreams,
    null,
    new Set(configured),
    silent,
  );
}

for (const engine of engines)
{
  test(`${engine} turning an account off refuses what waits as not sent, and nothing goes out when it returns`, async () =>
  {
    const workspace = await openWorkspace(engine);
    const { store, workspaceId, fleet } = workspace;
    try
    {
      const { accountId } = await store.createAccount();
      const inbox = new SqlCommandInbox(store);
      const principal = new GatewayPrincipal("caller", [{ workspaceId, accountIds: [accountId] }]);
      const ingress = new GatewayCommandIngress(inbox);
      await fleet.setDesired(desired(workspaceId, accountId, 0, true));
      const running = sendCommand(workspaceId, accountId, "running");
      const partly = sendCommand(workspaceId, accountId, "partly");
      const waiting = sendCommand(workspaceId, accountId, "waiting");
      const presence = {
        apiVersion: "1" as const,
        workspaceId,
        accountId,
        requestId: randomUUID(),
        type: "presence" as const,
        chatAddress: "200@s.whatsapp.net",
        composing: true,
      };
      for (const command of [running, partly, waiting, presence]) await ingress.submit(principal, command);
      const runtimeId = randomUUID();
      await fleet.heartbeat(runtimeId, 1, false, 60000);
      await fleet.coordinate();
      const lease = await store.acquire(accountId);
      await fleet.claimAssignment(lease, runtimeId, 1);
      assert.equal((await inbox.claim(lease))?.command.requestId, running.requestId);
      const operation = async (
        command: typeof partly,
        state: "PENDING" | "IN_FLIGHT",
        acceptedParts: number,
      ) =>
        store.transaction(async transaction =>
          transaction.insertInto("operation").values({
            workspace_id: workspaceId,
            account_id: accountId,
            key: command.message.idempotencyKey,
            digest: await outboundMessageDigest(command.message),
            native_ids: JSON.stringify(["ONE", "TWO"]),
            accepted_parts: acceptedParts,
            state,
          }).execute()
        );
      await operation(running, "IN_FLIGHT", 0);
      await operation(partly, "PENDING", 1);

      await fleet.setDesired(desired(workspaceId, accountId, 1, false));
      const refused = await inbox.result(accountId, waiting.requestId);
      assert.equal(refused.state, "COMPLETED");
      assert.equal(refused.failure, null);
      assert.ok(refused.response?.type === "send");
      assert.equal(refused.response.result.state, "FAILED");
      assert.equal(refused.response.result.acceptedParts, 0);
      assert.deepEqual(await store.operation(accountId, "waiting"), refused.response.result);
      const uncertain = await inbox.result(accountId, partly.requestId);
      assert.ok(uncertain.response?.type === "send");
      assert.equal(uncertain.response.result.state, "UNKNOWN");
      const ended = await inbox.result(accountId, presence.requestId);
      assert.deepEqual([ended.state, ended.failure], ["FAILED", "EXECUTION_FAILED"]);
      // The command that was already running is its owner's to finish.
      assert.equal((await inbox.result(accountId, running.requestId)).state, "EXECUTING");
      assert.equal(await inbox.claim(lease).catch(() => null), null);
      await lease.release();

      const late = sendCommand(workspaceId, accountId, "late");
      const answered = await ingress.submit(principal, late);
      assert.equal(answered.state, "COMPLETED");
      assert.ok(answered.response?.type === "send" && answered.response.result.state === "FAILED");
      // A second request with the key of a send still running cannot tell how that one ends, and does not end it.
      const twinAnswer = await ingress.submit(principal, { ...running, requestId: randomUUID() });
      assert.ok(twinAnswer.response?.type === "send");
      assert.equal(twinAnswer.response.result.state, "UNKNOWN");
      assert.equal((await store.operation(accountId, "running")).state, "IN_FLIGHT");

      await fleet.setDesired(desired(workspaceId, accountId, 2, true));
      assert.deepEqual(await ingress.submit(principal, late), answered);
      assert.deepEqual(await inbox.result(accountId, waiting.requestId), refused);
      const second = await store.acquire(accountId);
      try
      {
        await fleet.coordinate();
        await fleet.claimAssignment(second, runtimeId, 3);
        const interrupted = await inbox.result(accountId, running.requestId);
        assert.equal(interrupted.state, "COMPLETED");
        assert.ok(interrupted.response?.type === "send");
        assert.equal(interrupted.response.result.state, "UNKNOWN");
        assert.equal(await inbox.claim(second), null);
      }
      finally
      {
        await second.release();
      }
    }
    finally
    {
      await workspace.close();
    }
  });

  test(`${engine} removing an account erases all of it and leaves every other account as it was`, async () =>
  {
    const workspace = await openWorkspace(engine);
    const { store, workspaceId } = workspace;
    const objects = await new ObjectStore().start();
    const prefix = `test:${randomUUID()}`;
    const redis = createClient({ url: redisUrl, socket: { reconnectStrategy: false } });
    redis.on("error", () => undefined);
    const transport = new GatewayRedisTransport(
      new SqlRedisStreamStore(store),
      { enabled: true, url: redisUrl, prefix, accountRefreshMs: 60000 },
      [{ accountId: "*", principal: new GatewayPrincipal("all", [{ workspaceId, accountIds: "*" }]) }],
      silent,
    );
    try
    {
      const accountId = await populatedAccount(workspace);
      const other = await populatedAccount(workspace);
      await redis.connect();
      await transport.start();
      await transport.consumeOnce();
      // Streams begin at registration, so each account needs a result and an event of its own afterwards.
      for (const id of [accountId, other])
      {
        await new SqlCommandInbox(store).submit(sendCommand(workspaceId, id, "after-registration"));
      }
      for (let published = 0; published < 200 && await transport.publishOnce(); published++);
      const streams = Object.values(gatewayStreamNames(prefix, { workspaceId, accountId }));
      const otherStreams = Object.values(gatewayStreamNames(prefix, { workspaceId, accountId: other }));
      assert.equal(await redis.exists(streams), 3);
      const own = ["chat/one", "chat/two", "chat/three", "uploads/four", "uploads/five"].map(name =>
        `media/whatsapp/${workspaceId}/${accountId}/${name}`
      );
      const kept = [
        `media/whatsapp/${workspaceId}/${other}/chat/one`,
        `media/whatsapp/${randomUUID()}/${accountId}/chat/one`,
        `media/whatsapp/${workspaceId}/${accountId}-more/chat/one`,
        `tenants/${workspaceId}/${accountId}/runtime-file`,
      ];
      for (const key of [...own, ...kept]) objects.keys.add(key);
      const before = await rowsOf(workspace, other);
      const socket = new ControlledConnection();
      const removal = new AccountRemoval(
        store,
        workspace.fleet,
        () => socket,
        transport,
        objects.repository,
        new Set(),
        silent,
      );

      assert.deepEqual(await removal.remove(accountId), {
        apiVersion: "1",
        workspaceId,
        accountId,
        device: "UNLINK_SENT",
      });
      assert.equal(socket.unlinked, 1);
      for (const [table, rows] of Object.entries(await rowsOf(workspace, accountId)))
      {
        assert.deepEqual(rows, [], `${table} still has rows`);
      }
      assert.deepEqual(await rowsOf(workspace, other), before);
      assert.deepEqual([...objects.keys].sort(), [...kept].sort());
      assert.deepEqual([...objects.deleted].sort(), [...own].sort());
      // The transport goes on for the other accounts and does not create the streams again.
      await transport.consumeOnce();
      await transport.publishOnce();
      assert.equal(await redis.exists(streams), 0);
      assert.equal(await redis.exists(otherStreams), 3);

      assert.equal((await removal.remove(accountId)).device, "NOT_LINKED");
      assert.equal((await removal.remove(randomUUID())).device, "NOT_LINKED");
      assert.equal(socket.unlinked, 1);
      assert.deepEqual(await rowsOf(workspace, other), before);
    }
    finally
    {
      await transport.close();
      if (redis.isOpen) await redis.close();
      await objects.close();
      await workspace.close();
    }
  });

  test(`${engine} a removal that fails at any step is finished by asking again`, async () =>
  {
    const workspace = await openWorkspace(engine);
    const { store, workspaceId } = workspace;
    const objects = await new ObjectStore().start();
    try
    {
      for (const step of ["erase", "streams", "media"] as const)
      {
        const accountId = await populatedAccount(workspace);
        const key = `media/whatsapp/${workspaceId}/${accountId}/`;
        for (const name of ["one", "two", "three"]) objects.keys.add(key + name);
        objects.deleted.length = 0;
        objects.failAfter = step === "media" ? 1 : Number.POSITIVE_INFINITY;
        let failing = true;
        let streamRemovals = 0;
        const fail = (at: typeof step): void =>
        {
          if (failing && step === at) throw new Error("Injected failure");
        };
        const removal = new AccountRemoval(
          {
            workspaceId,
            account: id => store.account(id),
            acquireForRemoval: id => store.acquireForRemoval(id),
            assertEventsPublished: (id, streams) => store.assertEventsPublished(id, streams),
            eraseAccount: async (lease, streams) =>
            {
              fail("erase");
              await store.eraseAccount(lease, streams);
            },
            discardErasedLog: () => store.discardErasedLog(),
          },
          workspace.fleet,
          () => new ControlledConnection(),
          {
            publishedStreams: () => [],
            removeAccount: async () =>
            {
              fail("streams");
              streamRemovals++;
            },
          },
          objects.repository,
          new Set(),
          silent,
        );
        await assert.rejects(removal.remove(accountId));
        failing = false;
        objects.failAfter = Number.POSITIVE_INFINITY;
        const repeated = await removal.remove(accountId);
        assert.equal(repeated.device, step === "erase" ? "UNLINK_SENT" : "NOT_LINKED");
        assert.ok(streamRemovals > 0);
        assert.deepEqual([...objects.keys].filter(value => value.startsWith(key)), []);
        for (const rows of Object.values(await rowsOf(workspace, accountId))) assert.deepEqual(rows, []);
      }
    }
    finally
    {
      await objects.close();
      await workspace.close();
    }
  });

  test(`${engine} an event that waits for Redis delays the removal and is delivered before it`, async () =>
  {
    const workspace = await openWorkspace(engine);
    const { store, workspaceId, fleet } = workspace;
    const path = new RedisPath();
    const prefix = `test:${randomUUID()}`;
    const redis = createClient({ url: redisUrl, socket: { reconnectStrategy: false } });
    redis.on("error", () => undefined);
    const principal = new GatewayPrincipal("all", [{ workspaceId, accountIds: "*" }]);
    const transport = new GatewayRedisTransport(
      new SqlRedisStreamStore(store),
      { enabled: true, url: await path.start(), prefix, accountRefreshMs: 60000 },
      [{ accountId: "*", principal }],
      silent,
    );
    const socket = new ControlledConnection();
    const token = randomBytes(32).toString("hex");
    const gateway = new Gateway(store, () => socket);
    const http = new GatewayHttpTransport({ enabled: true, port: 0 }, [{
      store,
      commands: new GatewayCommandIngress(new SqlCommandInbox(store)),
      gateway,
      fleet,
      removal: new AccountRemoval(store, fleet, () => socket, transport, null, new Set(), silent),
    }], [{ token, principal }]);
    const drain = async () =>
    {
      for (let published = 0; published < 200 && await transport.publishOnce(); published++);
    };
    try
    {
      const accountId = await populatedAccount(workspace);
      const { events } = gatewayStreamNames(prefix, { workspaceId, accountId });
      const states = async () =>
        (await redis.xRange(events, "-", "+") ?? []).map(entry => JSON.parse(entry.message["payload"] ?? ""))
          .filter(event => event.type === "com.digows.whatsapp.account.updated.v1")
          .map(event => event.data.state);
      await redis.connect();
      await http.start();
      const client = new GatewayHttpClient({ url: http.origin!, token });
      await transport.start();
      await transport.consumeOnce();
      await drain();

      path.cut();
      const lease = await store.acquire(accountId);
      await store.setState(lease, "CONNECTING");
      await lease.release();
      await assert.rejects(drain());
      const before = await rowsOf(workspace, accountId);
      for (let attempt = 0; attempt < 2; attempt++)
      {
        await assert.rejects(client.removeAccount({ workspaceId, accountId }), {
          name: "GatewayHttpStatusError",
          status: 409,
          code: "EVENTS_PENDING",
        });
      }
      assert.equal(socket.unlinked, 0, "a refused removal unlinked the device");
      assert.deepEqual({ ...await rowsOf(workspace, accountId), account: [] }, { ...before, account: [] });
      assert.deepEqual(await states(), []);

      path.restore();
      await drain();
      assert.deepEqual(await states(), ["STOPPED", "CONNECTING"]);

      // An event that arrives while WhatsApp is being told is not erased either.
      socket.unlink = async () =>
      {
        await new SqlCommandInbox(store).submit(sendCommand(workspaceId, accountId, "while-unlinking"));
        return "UNLINK_SENT";
      };
      await assert.rejects(client.removeAccount({ workspaceId, accountId }), { code: "EVENTS_PENDING" });
      assert.equal((await rowsOf(workspace, accountId))["authentication"]?.length, 1);
      await drain();

      socket.unlink = async () => "UNLINK_SENT";
      assert.equal((await client.removeAccount({ workspaceId, accountId })).device, "UNLINK_SENT");
      for (const rows of Object.values(await rowsOf(workspace, accountId))) assert.deepEqual(rows, []);
      assert.equal(await redis.exists(events), 0);
    }
    finally
    {
      await http.close();
      await gateway.close();
      await transport.close();
      await path.close();
      if (redis.isOpen) await redis.close();
      await workspace.close();
    }
  });

  test(`${engine} only the streams that the gateway publishes delay a removal`, async () =>
  {
    const workspace = await openWorkspace(engine);
    const { store, workspaceId } = workspace;
    try
    {
      // The positions of the fixture's streams never move, as after the operator changed the prefix.
      const accountId = await populatedAccount(workspace);
      await new SqlCommandInbox(store).submit(sendCommand(workspaceId, accountId, "never-published"));
      const { results, events } = gatewayStreamNames("rows", { workspaceId, accountId });
      const pending = { name: "GatewayEventsPendingError" };
      await assert.rejects(store.assertEventsPublished(accountId, [results]), pending);
      await assert.rejects(store.assertEventsPublished(accountId, [events]), pending);
      const url = redisUrl!;
      const own = new GatewayPrincipal("own", [{ workspaceId, accountIds: [accountId] }]);
      const streams = new SqlRedisStreamStore(store);
      const bound = new GatewayRedisTransport(
        streams,
        { enabled: true, url, prefix: "rows" },
        [{ accountId, principal: own }],
        silent,
      );
      assert.deepEqual(bound.publishedStreams(accountId), [results, events]);
      assert.deepEqual(bound.publishedStreams(randomUUID()), []);
      const off = new GatewayRedisTransport(
        streams,
        { enabled: false },
        [{ accountId, principal: own }],
        silent,
      );
      assert.deepEqual(off.publishedStreams(accountId), []);
      assert.equal((await removalOf(workspace).remove(accountId)).device, "UNLINK_SENT");
    }
    finally
    {
      await workspace.close();
    }
  });

  test(`${engine} an account that is on, still stopping or configured is not removed`, async () =>
  {
    const workspace = await openWorkspace(engine);
    const { store, workspaceId, fleet } = workspace;
    try
    {
      const accountId = await populatedAccount(workspace);
      const socket = new ControlledConnection();
      const lease = await store.acquire(accountId);
      const before = await rowsOf(workspace, accountId);
      await assert.rejects(removalOf(workspace, () => socket).remove(accountId), GatewayConflictError);
      await lease.release();
      await assert.rejects(
        removalOf(workspace, () => socket, [accountId]).remove(accountId),
        GatewayConflictError,
      );
      assert.deepEqual(
        { ...await rowsOf(workspace, accountId), account: [] },
        { ...before, account: [] },
      );
      await fleet.setDesired(desired(workspaceId, accountId, 2, true));
      await assert.rejects(removalOf(workspace, () => socket).remove(accountId), GatewayConflictError);
      assert.equal(socket.unlinked, 0);
      await fleet.setDesired(desired(workspaceId, accountId, 3, false));

      // Turned on while WhatsApp is being told: nothing is erased.
      socket.unlink = async () =>
      {
        await fleet.setDesired(desired(workspaceId, accountId, 4, true));
        return "UNLINK_SENT";
      };
      await assert.rejects(removalOf(workspace, () => socket).remove(accountId), GatewayConflictError);
      assert.equal((await rowsOf(workspace, accountId))["event"]?.length, 1);
      await (await store.acquire(accountId)).release();
    }
    finally
    {
      await workspace.close();
    }
  });
}

test("the unlink connection tells WhatsApp and reports nothing it receives", async () =>
{
  const workspace = await openWorkspace("sqlite");
  const { store } = workspace;
  const sockets: NativeSocketFixture[] = [];
  const connect =
    (behave: (socket: NativeSocketFixture) => void): GatewayConnectionFactory => (_account, lease) =>
      new BaileysConnection(
        store,
        lease,
        null,
        configuration =>
        {
          const socket = new NativeSocketFixture(configuration);
          sockets.push(socket);
          setImmediate(() => behave(socket));
          return socket.socket;
        },
        30000,
        200,
        silent,
      );
  try
  {
    const observed: unknown[] = [];
    const accountId = await populatedAccount(workspace);
    const before = await rowsOf(workspace, accountId);
    const removal = removalOf(
      workspace,
      connect(socket =>
      {
        socket.events.emit("creds.update", {});
        socket.events.emit("messages.upsert", {
          type: "notify",
          messages: [{
            key: { id: "LATE", remoteJid: "200@s.whatsapp.net", fromMe: false },
            message: { conversation: "arrived while unlinking" },
            messageTimestamp: 1,
          }],
        });
        socket.update("open");
      }),
    );
    const erase = store.eraseAccount.bind(store);
    store.eraseAccount = async (lease, streams) =>
    {
      observed.push(await rowsOf(workspace, accountId));
      await erase(lease, streams);
    };
    assert.equal((await removal.remove(accountId)).device, "UNLINK_SENT");
    assert.equal(sockets[0]?.loggedOut, true);
    assert.equal(sockets[0]?.closed, true);
    assert.deepEqual(
      { ...observed[0] as object, account: [] },
      { ...before, account: [] },
      "the unlink connection stored or published something",
    );

    const unlinked = await populatedAccount(workspace, false);
    assert.equal(
      (await removalOf(workspace, connect(() => undefined)).remove(unlinked)).device,
      "NOT_LINKED",
    );
    assert.equal(sockets.length, 1);

    const revoked = await populatedAccount(workspace);
    assert.equal(
      (await removalOf(workspace, connect(socket => socket.update("close", 401))).remove(revoked)).device,
      "NOT_LINKED",
    );
    const unreachable = await populatedAccount(workspace);
    assert.equal(
      (await removalOf(workspace, connect(socket => socket.update("close", 428))).remove(unreachable)).device,
      "UNLINK_FAILED",
    );
    const unanswered = await populatedAccount(workspace);
    const stuck = connect(socket =>
    {
      socket.socket.logout = () => new Promise(() => undefined);
      socket.update("open");
    });
    assert.equal((await removalOf(workspace, stuck).remove(unanswered)).device, "UNLINK_FAILED");
    assert.ok(sockets.every(socket => socket.closed));
    for (const id of [revoked, unreachable, unanswered])
    {
      for (const rows of Object.values(await rowsOf(workspace, id))) assert.deepEqual(rows, []);
    }
  }
  finally
  {
    await workspace.close();
  }
});

test("SQLite files keep no text of a removed account, nor of what was deleted before this version", async () =>
{
  const workspace = await openWorkspace("sqlite");
  const { filename } = workspace;
  const holds = async (text: string): Promise<boolean> =>
  {
    for (const file of [filename, `${filename}-wal`])
    {
      if (existsSync(file) && (await readFile(file)).includes(text)) return true;
    }
    return false;
  };
  try
  {
    const accountId = await populatedAccount(workspace);
    assert.equal(await holds(privateText), true);
    await removalOf(workspace).remove(accountId);
    assert.equal(await holds(privateText), false);
    await workspace.storage.close();

    // A storage of an earlier version: rows were deleted without being overwritten.
    const earlier = new Database(filename);
    earlier.pragma("user_version = 0");
    earlier.pragma("secure_delete = OFF");
    earlier.exec("CREATE TABLE earlier(text text)");
    const insert = earlier.prepare("INSERT INTO earlier VALUES(?)");
    for (let index = 0; index < 500; index++) insert.run("DELETED-BEFORE-" + index);
    earlier.exec("DELETE FROM earlier; DROP TABLE earlier");
    earlier.close();
    assert.equal(await holds("DELETED-BEFORE-"), true);
    const configuration: StorageConfiguration = {
      engine: "sqlite",
      mode: "local",
      workspaceId: workspace.workspaceId,
      filename,
    };
    await migrateGatewayStorage(configuration);
    assert.equal(await holds("DELETED-BEFORE-"), false);
    const cleaned = await readFile(filename);
    await migrateGatewayStorage(configuration);
    assert.deepEqual(await readFile(filename), cleaned, "a second migration rewrote the file");
  }
  finally
  {
    await workspace.close();
  }
});

test("the client removes an account over HTTP within its scope, and an unknown one answers NOT_LINKED", async () =>
{
  const workspace = await openWorkspace("sqlite");
  const { store, workspaceId, fleet } = workspace;
  const accountId = await populatedAccount(workspace);
  const missing = randomUUID();
  const denied = await populatedAccount(workspace);
  const token = randomBytes(32).toString("hex");
  const gateway = new Gateway(store, () => new ControlledConnection());
  const http = new GatewayHttpTransport({ enabled: true, port: 0 }, [{
    store,
    commands: new GatewayCommandIngress(new SqlCommandInbox(store)),
    gateway,
    fleet,
    removal: removalOf(workspace),
  }], [{
    token,
    principal: new GatewayPrincipal("operator", [{ workspaceId, accountIds: [accountId, missing] }]),
  }]);
  try
  {
    await http.start();
    const client = new GatewayHttpClient({ url: http.origin!, token });
    await client.setDesired(desired(workspaceId, accountId, 2, true));
    await assert.rejects(client.removeAccount({ workspaceId, accountId }), { status: 409 });
    await client.setDesired(desired(workspaceId, accountId, 3, false));
    const removed = { apiVersion: "1", workspaceId, accountId, device: "UNLINK_SENT" };
    assert.deepEqual(await client.removeAccount({ workspaceId, accountId }), removed);
    assert.deepEqual(await client.removeAccount({ workspaceId, accountId }), {
      ...removed,
      device: "NOT_LINKED",
    });
    assert.deepEqual(await client.removeAccount({ workspaceId, accountId: missing }), {
      ...removed,
      accountId: missing,
      device: "NOT_LINKED",
    });
    await assert.rejects(client.removeAccount({ workspaceId, accountId: denied }), { status: 403 });
    assert.equal((await store.account(denied)).accountId, denied);
    const response = await fetch(`${http.origin}/v1/accounts/${workspaceId}/${accountId}/desired`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 405);
  }
  finally
  {
    await http.close();
    await gateway.close();
    await workspace.close();
  }
});

test("a running gateway removes an account made at runtime and refuses one of its configuration", async () =>
{
  const directory = await mkdtemp(join(temporaryRoot, "gateway-removal-runtime-"));
  const workspaceId = randomUUID();
  const configured = randomUUID();
  const accountId = randomUUID();
  const token = randomBytes(32).toString("hex");
  const configuration = {
    storage: { engine: "sqlite" as const, mode: "local" as const, directory },
    workspaces: [{ workspaceId, accounts: [{ accountId: configured, enabled: false }] }],
    http: { enabled: true, port: 0 },
    logging: { level: "silent" },
    principals: [{ id: "operator", httpToken: token, grants: [{ workspaceId, accountIds: "*" }] }],
  };
  await migrateGatewayRuntimeStorage(configuration.storage, [workspaceId]);
  const sockets: ControlledConnection[] = [];
  const runtime = new GatewayRuntime(configuration, () =>
  {
    const socket = new ControlledConnection();
    sockets.push(socket);
    return socket;
  });
  try
  {
    await runtime.start();
    const client = new GatewayHttpClient({ url: runtime.origin!, token });
    await client.registerAccount({ workspaceId, accountId }, "5511999998888");
    await client.setDesired(desired(workspaceId, accountId, 0, true));
    const connected = Date.now() + 15000;
    while (!sockets.length && Date.now() < connected) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sockets.length, 1);
    await client.setDesired(desired(workspaceId, accountId, 1, false));
    // The account answers 409 until its connection has stopped.
    let device: string | undefined;
    const stopped = Date.now() + 15000;
    while (!device && Date.now() < stopped)
    {
      device = await client.removeAccount({ workspaceId, accountId }).then(result => result.device, error =>
      {
        assert.equal(error.status, 409);
        return undefined;
      });
      if (!device) await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(device, "UNLINK_SENT");
    await assert.rejects(client.removeAccount({ workspaceId, accountId: configured }), { status: 409 });
    assert.equal(runtime.ready, true);
  }
  finally
  {
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  }
});
