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

test("a result the client cannot read rejects only its own request, and the ones after it still arrive", async () =>
{
  const scope = { workspaceId: randomUUID(), accountId: randomUUID() };
  const prefix = `test:${randomUUID()}`;
  const resultGroup = `consumer-${randomUUID()}`;
  const { results } = gatewayStreamNames(prefix, scope);
  const admin = createClient({ url: redisUrl });
  const client = new GatewayRedisClient({ ...scope, url: redisUrl, prefix, resultGroup, timeoutMs: 10000 });
  const request = (requestId: string) =>
    client.request({
      apiVersion: "1",
      ...scope,
      requestId,
      type: "presence",
      chatAddress: "200@s.whatsapp.net",
      composing: true,
    });
  const envelope = (type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      specversion: "1.0",
      id: randomUUID(),
      source: "urn:digows:whatsapp-gateway",
      type,
      subject: `accounts/${scope.accountId}`,
      time: new Date().toISOString(),
      datacontenttype: "application/json",
      workspaceid: scope.workspaceId,
      accountid: scope.accountId,
      ...extra,
      data: { apiVersion: "1", ...scope, ...data },
    });
  const command = (data: Record<string, unknown>) =>
    envelope("com.digows.whatsapp.command.updated.v1", {
      sequence: 1,
      response: null,
      failure: null,
      ...data,
    }, {
      sequence: 1,
    });
  try
  {
    await admin.connect();
    await client.start();
    const failed = randomUUID();
    const refused = randomUUID();
    const strange = randomUUID();
    const completed = randomUUID();
    const answers = Promise.allSettled([failed, refused, strange, completed].map(request));
    const response = { apiVersion: "1", ...scope, requestId: completed, type: "presence" };
    for (
      const payload of [
        command({ requestId: failed, state: "FAILED", failure: "NOT_IN_GROUP" }),
        envelope("com.digows.whatsapp.query.result.v1", {
          requestId: refused,
          response: null,
          failure: "TOO_LATE",
        }),
        command({ requestId: strange, state: "FAILED", failure: "551109000001 is not in the group" }),
        command({ requestId: randomUUID(), state: "PAUSED" }),
        "not JSON",
        command({ requestId: completed, state: "COMPLETED", response }),
      ]
    ) await admin.xAdd(results, "*", { payload });
    const [first, second, third, last] = await answers;
    for (const [answer, value] of [[first, /NOT_IN_GROUP/u], [second, /TOO_LATE/u]] as const)
    {
      assert.ok(answer?.status === "rejected" && answer.reason instanceof GatewayRemoteRequestError);
      assert.match(answer.reason.message, value);
    }
    // Only a value shaped like a failure code is named: the error may be logged.
    assert.ok(third?.status === "rejected" && third.reason instanceof GatewayRemoteRequestError);
    assert.doesNotMatch(third.reason.message, /5511/u);
    assert.deepEqual(last, { status: "fulfilled", value: response });
    // The last request is answered just before its record is acknowledged.
    const deadline = Date.now() + 5000;
    while ((await admin.xPending(results, resultGroup)).pending > 0 && Date.now() < deadline)
    {
      await setTimeout(10);
    }
    assert.equal((await admin.xPending(results, resultGroup)).pending, 0);
  }
  finally
  {
    await client.close();
    if (admin.isOpen) await admin.close();
  }
});
