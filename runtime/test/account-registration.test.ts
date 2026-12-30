import {
  GatewayAccountResultSchema,
  GatewayGroupListSchema,
  GatewayQueryCloudEventSchema,
  gatewayStreamNames,
} from "@digows/whatsapp-gateway-contracts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createClient } from "redis";
import { GatewayHttpClient, GatewayHttpStatusError } from "../../packages/chat-adapter/src/index.ts";
import { GatewayCommandIngress } from "../src/application/command-ingress.ts";
import { GatewayFleetParticipant } from "../src/application/fleet-participant.ts";
import { Gateway } from "../src/application/gateway.ts";
import { GatewayQueryService } from "../src/application/query-service.ts";
import { GatewayPrincipal } from "../src/domain/authorization.ts";
import { GatewayHttpTransport } from "../src/infrastructure/http/transport.ts";
import { GatewayRedisTransport, workspaceAccounts } from "../src/infrastructure/redis/transport.ts";
import { SqlCommandInbox } from "../src/infrastructure/sql/command-inbox.ts";
import { SqlFleetStore } from "../src/infrastructure/sql/fleet-store.ts";
import { SqlGatewayHistory } from "../src/infrastructure/sql/history.ts";
import { SqlRedisStreamStore } from "../src/infrastructure/sql/redis-stream-store.ts";
import {
  migrateGatewayStorage,
  openGatewayStorage,
  type StorageConfiguration,
} from "../src/infrastructure/sql/storage.ts";
import { ControlledConnection } from "./support/controlled-connection.ts";
import { testSchemaSetting } from "./support/database-schema.ts";

const temporaryRoot = process.env["TMPDIR"];
const postgresUrl = process.env["GATEWAY_TEST_DATABASE_URL"];
const redisUrl = process.env["GATEWAY_TEST_REDIS_URL"];
if (!temporaryRoot || !postgresUrl || !redisUrl)
{
  throw new Error("Explicit isolated SQL/Redis fixtures required");
}

for (const engine of ["sqlite", "postgresql"] as const)
{
  test(`${engine} HTTP registers an account at runtime, the fleet starts it once enabled, and its groups are listed`, async () =>
  {
    const directory = await mkdtemp(join(temporaryRoot, "gateway-registration-"));
    const workspaceId = randomUUID();
    const configuration: StorageConfiguration = engine === "sqlite"
      ? { engine, workspaceId, filename: join(directory, "registration.sqlite"), mode: "local" }
      : { engine, url: postgresUrl, mode: "cluster", ...testSchemaSetting };
    await migrateGatewayStorage(configuration);
    const storage = await openGatewayStorage(configuration);
    const store = storage.workspace(workspaceId);
    const accountId = randomUUID();
    const token = randomBytes(32).toString("hex");
    const narrowToken = randomBytes(32).toString("hex");
    const sockets: ControlledConnection[] = [];
    const gateway = new Gateway(store, () =>
    {
      const socket = new ControlledConnection();
      socket.groupNames.set("120363000000000002@g.us", "Trabalho");
      socket.groupNames.set("120363000000000001@g.us", "Família");
      sockets.push(socket);
      return socket;
    }, { minimumDelayMs: 0, maximumDelayMs: 0, typingDelayMs: 0 });
    const fleet = new SqlFleetStore(store);
    const participant = new GatewayFleetParticipant(fleet, gateway, { capacity: 2 });
    const http = new GatewayHttpTransport({ enabled: true, port: 0 }, [{
      store,
      commands: new GatewayCommandIngress(new SqlCommandInbox(store)),
      gateway,
      fleet,
    }], [
      { token, principal: new GatewayPrincipal("agent", [{ workspaceId, accountIds: "*" }]) },
      {
        token: narrowToken,
        principal: new GatewayPrincipal("narrow", [{ workspaceId, accountIds: [randomUUID()] }]),
      },
    ]);
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const registration = { apiVersion: "1", workspaceId, accountId, expectedAddress: "551199998888" };
    const clients: GatewayHttpClient[] = [];
    try
    {
      await http.start();
      const base = http.origin;
      assert.ok(base);
      const accountUrl = `${base}/v1/accounts/${workspaceId}/${accountId}`;
      const register = (body: unknown, authorization = headers) =>
        fetch(accountUrl, { method: "PUT", headers: authorization, body: JSON.stringify(body) });

      const created = await register(registration);
      assert.equal(created.status, 200);
      const account = GatewayAccountResultSchema.parse(await created.json());
      assert.equal(account.expectedAddress, "551199998888");
      assert.equal(account.pairingCode, null);
      assert.equal(account.state, "STOPPED");
      assert.equal((await register(registration)).status, 200);
      assert.equal((await register({ ...registration, expectedAddress: "551188887777" })).status, 409);
      assert.equal((await register({ ...registration, expectedAddress: "+551199998888" })).status, 400);
      assert.equal((await register({ ...registration, accountId: randomUUID() })).status, 400);
      assert.equal(
        (await register(registration, { ...headers, authorization: `Bearer ${narrowToken}` })).status,
        403,
      );
      assert.equal((await store.account(accountId)).expectedAddress, "551199998888");

      // The HTTP client calls the same routes: registration, then the desired state.
      const client = new GatewayHttpClient({ url: base, token });
      clients.push(client);
      const scope = { workspaceId, accountId };
      assert.equal((await client.registerAccount(scope, "551199998888")).expectedAddress, "551199998888");
      await assert.rejects(
        client.registerAccount(scope, "551188887777"),
        error => error instanceof GatewayHttpStatusError && error.status === 409,
      );
      const initial = await client.desired(scope);
      assert.equal(initial.revision, 0);
      assert.equal(initial.enabled, false);

      // Registration alone starts nothing; enabling it is the desired-state change the fleet acts on.
      await participant.tick();
      assert.equal(sockets.length, 0);
      const groupsUrl = `${accountUrl}/groups`;
      assert.equal((await fetch(groupsUrl, { headers })).status, 503);
      const enabled = await client.setDesired({
        apiVersion: "1",
        ...scope,
        expectedRevision: 0,
        enabled: true,
      });
      assert.equal(enabled.revision, 1);
      assert.equal(enabled.enabled, true);
      assert.equal((await client.desired(scope)).revision, 1);
      await assert.rejects(
        client.setDesired({ apiVersion: "1", ...scope, expectedRevision: 0, enabled: false }),
        error => error instanceof GatewayHttpStatusError && error.status === 409,
      );
      await participant.tick();
      assert.equal(sockets.length, 1);
      assert.equal((await store.account(accountId)).state, "CONNECTED");

      const listed = await fetch(groupsUrl, { headers });
      assert.equal(listed.status, 200);
      assert.deepEqual(GatewayGroupListSchema.parse(await listed.json()).groups, [
        { chatAddress: "120363000000000002@g.us", name: "Trabalho" },
        { chatAddress: "120363000000000001@g.us", name: "Família" },
      ]);
      assert.equal(
        (await fetch(groupsUrl, { headers: { authorization: `Bearer ${narrowToken}` } })).status,
        403,
      );
      assert.equal((await fetch(groupsUrl, { method: "POST", headers })).status, 405);
    }
    finally
    {
      for (const client of clients) await client.close();
      await http.close();
      await participant.close();
      await gateway.close();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test(`${engine} a workspace-wide Redis binding serves an account created after it connected`, async () =>
  {
    const directory = await mkdtemp(join(temporaryRoot, "gateway-redis-workspace-"));
    const workspaceId = randomUUID();
    const configuration: StorageConfiguration = engine === "sqlite"
      ? { engine, workspaceId, filename: join(directory, "streams.sqlite"), mode: "local" }
      : { engine, url: postgresUrl, mode: "cluster", ...testSchemaSetting };
    await migrateGatewayStorage(configuration);
    const storage = await openGatewayStorage(configuration);
    const store = storage.workspace(workspaceId);
    const prefix = `test:${randomUUID()}`;
    const configured = randomUUID();
    await store.createAccount(configured);
    const principal = new GatewayPrincipal("agent", [{ workspaceId, accountIds: "*" }]);
    const gateway = new Gateway(store, () => new ControlledConnection(), {
      minimumDelayMs: 0,
      maximumDelayMs: 0,
      typingDelayMs: 0,
    });
    const queries = new GatewayQueryService(store, gateway, new SqlGatewayHistory(store), gateway);
    const streamStore = new SqlRedisStreamStore(store);
    const redis = { enabled: true, url: redisUrl, prefix, reclaimIdleMs: 1, accountRefreshMs: 1 } as const;
    const transport = new GatewayRedisTransport(
      streamStore,
      redis,
      [{ accountId: workspaceAccounts, principal }],
      undefined,
      queries,
    );
    const client = createClient({ url: redisUrl, socket: { reconnectStrategy: false } });
    client.on("error", () => undefined);
    try
    {
      assert.throws(
        () =>
          new GatewayRedisTransport(streamStore, redis, [
            { accountId: workspaceAccounts, principal },
            { accountId: configured, principal },
          ]),
        /Duplicate Redis account binding/u,
      );
      assert.throws(
        () =>
          new GatewayRedisTransport(streamStore, redis, [{
            accountId: workspaceAccounts,
            principal: new GatewayPrincipal("narrow", [{ workspaceId, accountIds: [configured] }]),
          }]),
        /not authorized/u,
      );
      await client.connect();
      await transport.start();
      await transport.consumeOnce();

      const created = randomUUID();
      await store.registerAccount(created, "551199998888");
      const streams = gatewayStreamNames(prefix, { workspaceId, accountId: created });
      const requestId = randomUUID();
      await new Promise(resolve => setTimeout(resolve, 5));
      await client.xAdd(streams.commands, "*", {
        payload: JSON.stringify({
          apiVersion: "1",
          workspaceId,
          accountId: created,
          requestId,
          type: "account.get",
        }),
      });
      for (let attempt = 0; attempt < 5 && await transport.consumeOnce() === 0; attempt++)
      {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal((await client.xPending(streams.commands, "gateway")).pending, 0);
      const results = await client.xRange(streams.results, "-", "+");
      assert.ok(results);
      const replies = results.map(result =>
        GatewayQueryCloudEventSchema.parse(JSON.parse(result.message["payload"]!))
      );
      const reply = replies.find(event => event.data.requestId === requestId);
      assert.ok(reply);
      assert.equal(reply.data.failure, null);
      assert.equal(reply.data.response?.type, "account.get");
      assert.equal(
        reply.data.response?.type === "account.get" ? reply.data.response.result.expectedAddress : null,
        "551199998888",
      );
    }
    finally
    {
      await transport.close();
      await gateway.close();
      if (client.isOpen) await client.close();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
