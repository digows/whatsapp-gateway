import { type GatewayCloudEvent, gatewayStreamNames } from "@digows/whatsapp-gateway-contracts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createClient } from "redis";
import { GatewayRedisEvents, type GatewayUnreadableEvent } from "../src/redis-client.ts";
const redisUrl = process.env["GATEWAY_TEST_REDIS_URL"];
if (!redisUrl) throw new Error("Explicit isolated Redis fixture required");
const phoneLike = "551109000001";

function fixture(onUnreadable?: (event: GatewayUnreadableEvent) => void)
{
  const scope = { workspaceId: randomUUID(), accountId: randomUUID() };
  const prefix = `test:${randomUUID()}`;
  const group = `consumer-${randomUUID()}`;
  const stream = gatewayStreamNames(prefix, scope).events;
  const admin = createClient({ url: redisUrl as string });
  const events = new GatewayRedisEvents({
    ...scope,
    url: redisUrl as string,
    prefix,
    group,
    reclaimIdleMs: 20,
    ...(onUnreadable ? { onUnreadable } : {}),
  });
  const add = (payload: string) => admin.xAdd(stream, "*", { payload });
  const event = (
    id: string,
    data: Record<string, unknown>,
    type = "com.digows.whatsapp.message.rejected.v1",
  ) =>
    JSON.stringify({
      specversion: "1.0",
      id,
      source: "urn:digows:whatsapp-gateway",
      type,
      subject: `accounts/${scope.accountId}`,
      time: new Date().toISOString(),
      datacontenttype: "application/json",
      workspaceid: scope.workspaceId,
      accountid: scope.accountId,
      sequence: 1,
      data: { ...scope, ...data },
    });
  const pending = async () => (await admin.xPending(stream, group)).pending;
  const close = async () =>
  {
    await events.close();
    if (admin.isOpen) await admin.close();
  };
  return { scope, admin, events, add, event, pending, close };
}

test("an unreadable event is reported and skipped, while one whose handler fails is handled again", async () =>
{
  const reports: GatewayUnreadableEvent[] = [];
  const { scope, admin, events, add, event, pending, close } = fixture(report => void reports.push(report));
  const handled: string[] = [];
  const handler = async (received: GatewayCloudEvent) => void handled.push(received.id);
  try
  {
    await admin.connect();
    const retried = randomUUID();
    const last = randomUUID();
    const records = [
      await add(event(randomUUID(), { errorName: "Refused", [phoneLike]: phoneLike })),
      await add(event(randomUUID(), { errorName: { name: phoneLike } })),
      await add(event(randomUUID(), { errorName: "Refused" }, `com.digows.whatsapp.${phoneLike}`)),
      await add(phoneLike),
      await add(`not JSON ${phoneLike}`),
    ];
    await add(event(retried, { errorName: "Refused" }));
    await add(event(last, { errorName: "Refused" }));

    for (const _ of records) assert.equal(await events.consumeOnce(handler), true);
    assert.deepEqual(handled, []);
    assert.equal(await pending(), 0);
    assert.deepEqual(reports.map(report => report.recordId), records);
    for (const report of reports)
    {
      assert.deepEqual({ workspaceId: report.workspaceId, accountId: report.accountId }, scope);
      assert.ok(report.issues.length > 0);
    }
    const type = "com.digows.whatsapp.message.rejected.v1";
    assert.deepEqual(reports.map(report => report.eventType), [type, type, null, null, null]);
    assert.deepEqual(reports[0]?.issues, [{ path: "data", code: "unrecognized_keys" }]);
    assert.deepEqual(reports[1]?.issues, [{ path: "data.errorName", code: "invalid_type" }]);
    assert.doesNotMatch(JSON.stringify(reports), new RegExp(phoneLike, "u"));

    await assert.rejects(
      events.consumeOnce(async () =>
      {
        throw new Error("Database is down");
      }),
      /Database is down/u,
    );
    assert.equal(await pending(), 1);
    await setTimeout(30);
    while (await events.consumeOnce(handler));
    assert.deepEqual([...handled].sort(), [retried, last].sort());
    assert.equal(await pending(), 0);
    assert.equal(reports.length, records.length);
  }
  finally
  {
    await close();
  }
});

for (
  const [name, onUnreadable] of [
    ["without a callback", undefined],
    ["when the callback throws", () =>
    {
      throw new Error("Report failed");
    }],
  ] as const
)
{
  test(`${name}, an unreadable event is written to console.warn without its content`, async (context) =>
  {
    const warn = context.mock.method(console, "warn", () => undefined);
    const { scope, admin, events, add, event, pending, close } = fixture(onUnreadable);
    try
    {
      await admin.connect();
      const record = await add(event(randomUUID(), { errorName: { name: phoneLike } }));
      assert.equal(await events.consumeOnce(async () => assert.fail("The event is not readable")), true);
      assert.equal(await pending(), 0);
      assert.equal(warn.mock.callCount(), 1);
      const line = warn.mock.calls[0]?.arguments.join(" ") ?? "";
      for (const expected of [scope.accountId, record, "message.rejected.v1", "data.errorName"])
      {
        assert.ok(line.includes(expected), expected);
      }
      assert.ok(!line.includes(phoneLike));
    }
    finally
    {
      await close();
    }
  });
}
