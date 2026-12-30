import { gatewayStreamNames } from "@digows/whatsapp-gateway-contracts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createClient } from "redis";
import { GatewayRedisClient } from "../src/redis-client.ts";
import { GatewayRemoteRequestError } from "../src/remote-client.ts";
const redisUrl = process.env["GATEWAY_TEST_REDIS_URL"];
if (!redisUrl) throw new Error("Explicit isolated Redis fixture required");

function fixture()
{
  const scope = { workspaceId: randomUUID(), accountId: randomUUID() };
  const prefix = `test:${randomUUID()}`;
  const { results } = gatewayStreamNames(prefix, scope);
  const client = (resultGroup: string, staleGroupMs?: number) =>
    new GatewayRedisClient({
      ...scope,
      url: redisUrl!,
      prefix,
      resultGroup,
      timeoutMs: 10000,
      ...(staleGroupMs === undefined ? {} : { staleGroupMs }),
    });
  const request = (gateway: GatewayRedisClient, requestId: string) =>
    gateway.request({
      apiVersion: "1",
      ...scope,
      requestId,
      type: "presence",
      chatAddress: "200@s.whatsapp.net",
      composing: true,
    });
  const completed = (requestId: string) =>
  {
    const response = { apiVersion: "1", ...scope, requestId, type: "presence" };
    const payload = JSON.stringify({
      specversion: "1.0",
      id: randomUUID(),
      source: "urn:digows:whatsapp-gateway",
      type: "com.digows.whatsapp.command.updated.v1",
      subject: `accounts/${scope.accountId}`,
      time: new Date().toISOString(),
      datacontenttype: "application/json",
      workspaceid: scope.workspaceId,
      accountid: scope.accountId,
      sequence: 1,
      data: {
        apiVersion: "1",
        ...scope,
        requestId,
        state: "COMPLETED",
        sequence: 1,
        response,
        failure: null,
      },
    });
    return { response, payload };
  };
  return { results, client, request, completed };
}
async function groups(admin: { xInfoGroups(key: string): Promise<Array<{ name: unknown }>> }, results: string)
{
  return (await admin.xInfoGroups(results)).map(group => String(group.name)).sort();
}

test("a result group starts at the end of the stream and is removed when its client closes", async () =>
{
  const { results, client, request, completed } = fixture();
  const admin = createClient({ url: redisUrl });
  const group = `consumer-${randomUUID()}`;
  const gateway = client(group);
  try
  {
    await admin.connect();
    const requestId = randomUUID();
    const old = completed(requestId);
    const oldId = await admin.xAdd(results, "*", { payload: old.payload });
    await gateway.start();
    const [info] = await admin.xInfoGroups(results);
    assert.equal(info?.name, group);
    assert.equal(info?.["last-delivered-id"], oldId, "the group starts after what was already written");
    assert.equal(info?.consumers, 1, "the group is created with its consumer");
    const answer = request(gateway, requestId);
    const early = await Promise.race([answer.then(() => "answered"), setTimeout(500, "waiting")]);
    assert.equal(early, "waiting", "a result written before the client started is not read");
    await admin.xAdd(results, "*", { payload: completed(requestId).payload });
    assert.deepEqual(await answer, old.response);
    await gateway.close();
    assert.deepEqual(await groups(admin, results), []);
  }
  finally
  {
    await gateway.close();
    if (admin.isOpen) await admin.close();
  }
});

test("a starting client removes only result groups whose every consumer stopped reading long ago", async () =>
{
  const { results, client } = fixture();
  const admin = createClient({ url: redisUrl });
  const abandoned = `abandoned-${randomUUID()}`;
  const fresh = `fresh-${randomUUID()}`;
  const empty = `empty-${randomUUID()}`;
  const live = client(`live-${randomUUID()}`);
  const starting = client(`starting-${randomUUID()}`, 1500);
  try
  {
    await admin.connect();
    await live.start();
    // An instance that ended without closing its client: its group keeps a consumer that never reads again.
    await admin.xGroupCreate(results, abandoned, "$");
    await admin.xGroupCreateConsumer(results, abandoned, "gone");
    await admin.xGroupCreate(results, empty, "$");
    await setTimeout(2000);
    // Another instance that has just created its group, with its consumer, and not read yet.
    await admin.xGroupCreate(results, fresh, "$");
    await admin.xGroupCreateConsumer(results, fresh, "new");
    await starting.start();
    const left = await groups(admin, results);
    assert.ok(!left.includes(abandoned), "the abandoned group is removed");
    for (const kept of [fresh, empty])
    {
      assert.ok(left.includes(kept), `${kept} is kept`);
    }
    assert.equal(left.length, 4, "the live and the starting clients keep theirs");
  }
  finally
  {
    await starting.close();
    await live.close();
    if (admin.isOpen) await admin.close();
  }
});

test("a client whose result group was removed fails what was pending, recreates it and answers the next request", async () =>
{
  const { results, client, request, completed } = fixture();
  const admin = createClient({ url: redisUrl });
  const group = `consumer-${randomUUID()}`;
  const gateway = client(group);
  try
  {
    await admin.connect();
    await gateway.start();
    const lost = request(gateway, randomUUID());
    await setTimeout(100);
    await admin.xGroupDestroy(results, group);
    const failure = await lost.then(() => null, (error: unknown) => error);
    assert.ok(failure instanceof GatewayRemoteRequestError);
    assert.match(failure.message, /group was removed; preserve operation identities/);
    const deadline = Date.now() + 5000;
    while (!(await groups(admin, results)).includes(group) && Date.now() < deadline) await setTimeout(25);
    assert.deepEqual(await groups(admin, results), [group]);
    const requestId = randomUUID();
    const next = request(gateway, requestId);
    const result = completed(requestId);
    await setTimeout(100);
    await admin.xAdd(results, "*", { payload: result.payload });
    assert.deepEqual(await next, result.response);
  }
  finally
  {
    await gateway.close();
    if (admin.isOpen) await admin.close();
  }
});
