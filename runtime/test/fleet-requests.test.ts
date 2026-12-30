import {
  AccountRemovalResultSchema,
  DesiredAccountSchema,
  GatewayAccountResultSchema,
  GatewayQueryCloudEventSchema,
  gatewayStreamNames,
} from "@digows/whatsapp-gateway-contracts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "redis";
import { GatewayRuntime } from "../src/application/runtime.ts";
import { openGatewayStorage, type StorageConfiguration } from "../src/infrastructure/sql/storage.ts";
import { ControlledConnection } from "./support/controlled-connection.ts";
import { testSchemaSetting } from "./support/database-schema.ts";
const postgresUrl = process.env["GATEWAY_TEST_DATABASE_URL"];
const redisUrl = process.env["GATEWAY_TEST_REDIS_URL"];
if (!postgresUrl || !redisUrl) throw new Error("Explicit owned fixtures required");
const groupAddress = "120363000000000001@g.us";
const token = randomUUID();
const number = "5511099998888";
const nativeAddress = `${number}@s.whatsapp.net`;

/** Two gateways over one database and one Redis, as two instances of a deployment. */
async function openFleet()
{
  const workspaceId = randomUUID();
  const prefix = `test:${randomUUID()}`;
  const storageConfiguration: StorageConfiguration = {
    engine: "postgresql",
    mode: "cluster",
    url: postgresUrl!,
    ...testSchemaSetting,
  };
  const storage = await openGatewayStorage(storageConfiguration);
  const store = storage.workspace(workspaceId);
  /** Which gateway opened each session, in order. */
  const sessions: { gateway: number; accountId: string; connection: ControlledConnection }[] = [];
  const gateways = [0, 1].map(gateway =>
    new GatewayRuntime({
      storage: storageConfiguration,
      workspaces: [{ workspaceId, fleet: { reconcileIntervalMs: 100, membershipLifetimeMs: 3000 } }],
      http: { enabled: true, port: 0 },
      principals: [{ id: "consumer", httpToken: token, grants: [{ workspaceId, accountIds: "*" }] }],
      redis: {
        transport: { enabled: true, url: redisUrl, prefix, accountRefreshMs: 100 },
        bindings: [{ workspaceId, accountId: "*", principalId: "consumer" }],
      },
      logging: { level: "silent" },
    }, account =>
    {
      const connection = new ControlledConnection();
      connection.groupNames.set(groupAddress, `asked through ${gateway}`);
      connection.start = async (_account, events) =>
      {
        // Paired, so that another gateway may open the session after this one.
        await store.transaction(async transaction =>
        {
          await transaction.insertInto("authentication").values({
            workspace_id: workspaceId,
            account_id: account.accountId,
            category: "credentials",
            key_id: "default",
            serialized_value: JSON.stringify({ me: { id: nativeAddress }, account: {} }),
          }).onConflict(conflict => conflict.doNothing()).execute();
        });
        connection.events = events;
        await events.state("CONNECTED", nativeAddress);
      };
      sessions.push({ gateway, accountId: account.accountId, connection });
      return connection;
    })
  );
  const client = createClient({ url: redisUrl! });
  client.on("error", () => undefined);
  await client.connect();
  for (const gateway of gateways) await gateway.start();
  const answers = async (accountId: string) =>
  {
    const { results } = gatewayStreamNames(prefix, { workspaceId, accountId });
    return (await client.xRange(results, "-", "+") ?? []).flatMap(record =>
    {
      const event = GatewayQueryCloudEventSchema.safeParse(JSON.parse(record.message["payload"]!));
      return event.success ? [event.data.data] : [];
    });
  };
  return {
    workspaceId,
    store,
    sessions,
    gateways,
    client,
    answers,
    ask: async (accountId: string, query: object): Promise<string> =>
    {
      const requestId = randomUUID();
      const { commands } = gatewayStreamNames(prefix, { workspaceId, accountId });
      await client.xAdd(commands, "*", {
        payload: JSON.stringify({ apiVersion: "1", workspaceId, accountId, requestId, ...query }),
      });
      return requestId;
    },
    answersOf: async (accountId: string, requestIds: readonly string[]) =>
    {
      const deadline = Date.now() + 40000;
      while (Date.now() < deadline)
      {
        const received = (await answers(accountId)).filter(answer => requestIds.includes(answer.requestId));
        if (new Set(received.map(answer => answer.requestId)).size === requestIds.length) return received;
        await delay(50);
      }
      throw new Error("Not every request was answered");
    },
    http: (gateway: number, method: string, accountId: string, path = "", body?: object) =>
      fetch(`${gateways[gateway]!.origin}/v1/accounts/${workspaceId}/${accountId}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify({ apiVersion: "1", workspaceId, accountId, ...body }) } : {}),
      }),
    close: async () =>
    {
      for (const gateway of gateways) await gateway.close();
      await client.close();
      await storage.close();
    },
  };
}
async function until(condition: () => boolean | Promise<boolean>): Promise<void>
{
  const deadline = Date.now() + 20000;
  while (!await condition())
  {
    if (Date.now() > deadline) throw new Error("Condition not met");
    await delay(25);
  }
}

test("only the session owner reads an account's requests, and the next owner answers those that wait", async () =>
{
  const fleet = await openFleet();
  try
  {
    const accountId = randomUUID();
    const offAccountId = randomUUID();
    for (const id of [accountId, offAccountId])
    {
      assert.equal((await fleet.http(0, "PUT", id, "", { expectedAddress: number })).status, 200);
    }
    // Nobody has a session yet: either gateway takes the requests in, and answers those that need no session.
    const [unowned] = await fleet.answersOf(offAccountId, [
      await fleet.ask(offAccountId, { type: "account.get" }),
    ]);
    assert.equal(unowned?.failure, null);

    assert.equal(
      (await fleet.http(1, "PUT", accountId, "/desired", { expectedRevision: 0, enabled: true })).status,
      200,
    );
    await until(async () => (await fleet.store.account(accountId)).state === "CONNECTED");
    // Both gateways have seen the placement after a reconciliation of each.
    await delay(500);
    const owner = fleet.sessions[0]!.gateway;
    const other = 1 - owner;
    const requests: string[] = [];
    for (let index = 0; index < 30; index++)
    {
      requests.push(
        await fleet.ask(
          accountId,
          index % 2 ? { type: "group.list" } : { type: "group.get", chatAddress: groupAddress },
        ),
      );
    }
    for (const answer of await fleet.answersOf(accountId, requests))
    {
      assert.equal(answer.failure, null);
      const name = answer.response?.type === "group.get"
        ? answer.response.result.name
        : answer.response?.type === "group.list"
        ? answer.response.result.groups[0]?.name
        : undefined;
      assert.equal(name, `asked through ${owner}`);
    }

    const stopping = fleet.gateways[owner]!.close();
    const waiting: string[] = [];
    for (let index = 0; index < 5; index++)
    {
      waiting.push(await fleet.ask(accountId, { type: "group.get", chatAddress: groupAddress }));
    }
    await stopping;
    for (const answer of await fleet.answersOf(accountId, waiting))
    {
      assert.equal(answer.failure, null);
      assert.ok(answer.response?.type === "group.get");
      assert.equal(answer.response.result.name, `asked through ${other}`);
    }
    assert.deepEqual(fleet.sessions.map(session => session.gateway), [owner, other]);
  }
  finally
  {
    await fleet.close();
  }
});

test("an account is registered, turned on, observed, turned off and removed through any gateway", async () =>
{
  const fleet = await openFleet();
  try
  {
    // Whichever gateway owns each session, one of the two passes asks everything of the one that does not.
    for (const asked of [0, 1])
    {
      const accountId = randomUUID();
      assert.equal(
        (await fleet.http(asked, "PUT", accountId, "", { expectedAddress: number })).status,
        200,
      );
      const enabled = DesiredAccountSchema.parse(
        await (await fleet.http(asked, "PUT", accountId, "/desired", { expectedRevision: 0, enabled: true }))
          .json(),
      );
      await until(async () => (await fleet.store.account(accountId)).state === "CONNECTED");
      const session = fleet.sessions.find(value => value.accountId === accountId);
      assert.ok(session);
      // While it pairs, the owner stores the QR and the code, and any gateway shows them.
      await session.connection.events.state("AWAITING_PAIRING", undefined, "synthetic-qr", "ABCD1234");
      for (const gateway of [0, 1])
      {
        const observed = GatewayAccountResultSchema.parse(
          await (await fleet.http(gateway, "GET", accountId)).json(),
        );
        assert.equal(observed.state, "AWAITING_PAIRING");
        assert.equal(observed.qr, "synthetic-qr");
        assert.equal(observed.pairingCode, "ABCD1234");
        assert.equal((await fleet.http(gateway, "GET", accountId, "/desired")).status, 200);
        assert.equal((await fleet.http(gateway, "DELETE", accountId)).status, 409);
      }
      await session.connection.events.state("CONNECTED", nativeAddress);
      assert.equal(
        (await fleet.http(asked, "PUT", accountId, "/desired", {
          expectedRevision: enabled.revision,
          enabled: false,
        })).status,
        200,
      );
      await until(async () =>
      {
        const response = await fleet.http(asked, "DELETE", accountId);
        if (response.status === 409) return false;
        assert.equal(response.status, 200);
        assert.equal(AccountRemovalResultSchema.parse(await response.json()).device, "UNLINK_SENT");
        return true;
      });
      for (const gateway of [0, 1]) assert.equal((await fleet.http(gateway, "GET", accountId)).status, 404);
      // The other gateway forgets the account too, and does not bring its streams back.
      await until(() => fleet.gateways.every(gateway => gateway.ready));
      await delay(500);
      assert.ok(fleet.gateways.every(gateway => gateway.ready));
      assert.deepEqual(await fleet.client.keys(`*${accountId}*`), []);
    }
  }
  finally
  {
    await fleet.close();
  }
});
