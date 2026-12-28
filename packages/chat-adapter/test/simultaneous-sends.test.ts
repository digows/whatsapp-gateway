import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createClient } from "redis";
import { migrateGatewayRuntimeStorage } from "../../../runtime/src/application/configuration/storage-configuration.ts";
import { GatewayRuntime } from "../../../runtime/src/application/runtime.ts";
import { ControlledConnection } from "../../../runtime/test/support/controlled-connection.ts";
import { GatewayRedisClient } from "../src/redis-client.ts";
import { GatewayRemoteClient } from "../src/remote-client.ts";
const temporaryRoot = process.env["TMPDIR"];
const redisUrl = process.env["GATEWAY_TEST_REDIS_URL"];
if (!temporaryRoot || !redisUrl) throw new Error("Explicit isolated SQL/Redis fixtures required");

test("six simultaneous sends are answered well within 30 seconds while Redis writes to disk once a second", async (context) =>
{
  const directory = await mkdtemp(join(temporaryRoot, "gateway-simultaneous-"));
  const workspaceId = randomUUID();
  const accountId = randomUUID();
  const prefix = `test:${randomUUID()}`;
  const configuration = {
    storage: { engine: "sqlite", mode: "local", directory },
    workspaces: [{
      workspaceId,
      accounts: [{ accountId, enabled: true }],
      fleet: { reconcileIntervalMs: 20, membershipLifetimeMs: 1000 },
    }],
    gateway: { minimumDelayMs: 0, maximumDelayMs: 0, typingDelayMs: 0 },
    http: { enabled: false },
    logging: { level: "silent" },
    principals: [{ id: "consumer", grants: [{ workspaceId, accountIds: [accountId] }] }],
    redis: {
      transport: { enabled: true, url: redisUrl, prefix },
      bindings: [{ workspaceId, accountId, principalId: "consumer" }],
    },
  };
  await migrateGatewayRuntimeStorage(configuration.storage, [workspaceId]);
  const socket = new ControlledConnection();
  const runtime = new GatewayRuntime(configuration, () => socket);
  const admin = createClient({ url: redisUrl, socket: { reconnectStrategy: false } });
  admin.on("error", () => undefined);
  const scope = { workspaceId, accountId };
  const client = new GatewayRemoteClient(
    scope,
    new GatewayRedisClient({
      ...scope,
      url: redisUrl,
      prefix,
      resultGroup: `consumer-${randomUUID()}`,
      timeoutMs: 120000,
    }),
  );
  let appendfsync: string | undefined;
  try
  {
    await admin.connect();
    appendfsync = (await admin.configGet("appendfsync"))["appendfsync"];
    await admin.configSet("appendfsync", "everysec");
    await runtime.start();
    const startedAt = performance.now();
    const answers = await Promise.all(Array.from({ length: 6 }, async (_, index) =>
    {
      const result = await client.send(accountId, {
        channel: "WHATSAPP",
        contentKind: "TEXT",
        senderAddress: "100@s.whatsapp.net",
        recipientAddress: `20${String(index)}@s.whatsapp.net`,
        idempotencyKey: `simultaneous-${String(index)}`,
        text: "one of six",
      });
      return { state: result.state, seconds: (performance.now() - startedAt) / 1000 };
    }));
    context.diagnostic(
      `answered after ${answers.map(({ seconds }) => seconds.toFixed(1)).join(", ")} seconds`,
    );
    assert.deepEqual(answers.map(({ state }) => state), Array(6).fill("ACCEPTED"));
    assert.equal(socket.sent.length, 6);
    const slowest = Math.max(...answers.map(({ seconds }) => seconds));
    assert.ok(slowest < 15, `the last answer took ${slowest.toFixed(1)} seconds`);
  }
  finally
  {
    await client.close();
    await runtime.close();
    if (admin.isOpen)
    {
      if (appendfsync !== undefined) await admin.configSet("appendfsync", appendfsync);
      await admin.close();
    }
    await rm(directory, { recursive: true, force: true });
  }
});
