import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SendAttempt, SendCancelledError } from "../src/domain/send-attempt.ts";
import { ConnectedAccount, group } from "./support/connected-account.ts";

const person = "200@s.whatsapp.net";

function events(account: ConnectedAccount, event: string): Record<string, unknown>[]
{
  return account.logged.filter(line => line["event"] === event);
}

for (const [chat, recipient] of [["private", person], ["group", group]] as const)
{
  test(`a ${chat} send whose devices or keys cannot be read is not sent, and the account stays connected`, async () =>
  {
    const account = await ConnectedAccount.open();
    try
    {
      account.socket.lookup = async () =>
      {
        throw new Error("Timed Out");
      };
      await account.assertNotSent(await account.send(recipient, "refused"), "refused");
      assert.equal(events(account, "gateway_send_not_sent").length, 1);
      assert.deepEqual(events(account, "gateway_send_unknown"), []);
      assert.doesNotMatch(JSON.stringify(account.logged), /120363000000000001|100@s|200@s/u);

      account.socket.lookup = undefined;
      const repeated = await account.send(recipient, "refused");
      assert.ok(repeated.response?.type === "send");
      assert.equal(repeated.response.result.state, "FAILED");
      assert.deepEqual(account.socket.sent, []);
      const next = await account.send(recipient, "next");
      assert.ok(next.response?.type === "send");
      assert.equal(next.response.result.state, "ACCEPTED");
      assert.equal(account.socket.sent.length, 1);
    }
    finally
    {
      await account.close();
    }
  });

  test(`a ${chat} send given up on never leaves, however late WhatsApp answers`, async () =>
  {
    const account = await ConnectedAccount.open();
    try
    {
      let answer = (): void => undefined;
      account.socket.lookup = () => new Promise(resolve => answer = resolve);
      await account.assertNotSent(await account.send(recipient, "silent"), "silent");
      assert.deepEqual(events(account, "gateway_cancelled_send_ended"), []);

      // The next send starts while Baileys still waits for the first one's answer.
      account.socket.lookup = undefined;
      const sending = account.send(recipient, "next");
      await delay(200);
      answer();
      const next = await sending;
      assert.ok(next.response?.type === "send");
      assert.equal(next.response.result.state, "ACCEPTED");
      const nextOperation = await account.store.operation(account.accountId, "next");
      assert.deepEqual(account.socket.sent.map(({ options }) => options?.messageId), nextOperation.nativeIds);
      assert.equal((await account.store.operation(account.accountId, "silent")).state, "FAILED");
      assert.equal(events(account, "gateway_cancelled_send_ended").length, 1);
      // The end of the first send leaves the next one the group it read.
      assert.deepEqual(account.socket.groupQueries, recipient === group ? [group, group] : []);
    }
    finally
    {
      await account.close();
    }
  });

  test(`a ${chat} send that the gateway's stop interrupts before the write stays for the next owner`, async () =>
  {
    const account = await ConnectedAccount.open();
    try
    {
      let answer = (): void => undefined;
      const asked = new Promise<void>(resolve =>
      {
        account.socket.lookup = () =>
        {
          resolve();
          return new Promise(settle => answer = settle);
        };
      });
      const sending = account.send(recipient, "interrupted", false);
      await asked;
      await account.stop();
      const result = await sending;
      // WhatsApp's answer comes after the stop, and the message still does not leave.
      answer();
      await delay(50);
      assert.equal(result.state, "EXECUTING");
      const operation = await account.store.operation(account.accountId, "interrupted");
      assert.deepEqual([operation.state, operation.acceptedParts], ["PENDING", 0]);
      assert.deepEqual(account.socket.sent, []);
      assert.equal(events(account, "gateway_send_interrupted").length, 1);
      assert.deepEqual(events(account, "gateway_send_not_sent"), []);
    }
    finally
    {
      await account.close();
    }
  });

  for (
    const [name, write] of [
      ["fails", () => Promise.reject(new Error("Connection Closed"))],
      ["never ends", () => new Promise<void>(() => undefined)],
    ] as const
  )
  {
    test(`a ${chat} send whose write ${name} stays UNKNOWN and is never written again`, async () =>
    {
      const account = await ConnectedAccount.open();
      try
      {
        account.socket.write = write;
        const result = await account.send(recipient, "written");
        assert.ok(result.response?.type === "send");
        assert.equal(result.response.result.state, "UNKNOWN");
        assert.equal((await account.store.account(account.accountId)).state, "FAILED");
        assert.equal(events(account, "gateway_send_unknown").length, 1);
        assert.deepEqual(events(account, "gateway_send_not_sent"), []);
        account.socket.write = undefined;
        const repeated = await account.send(recipient, "written");
        assert.ok(repeated.response?.type === "send");
        assert.equal(repeated.response.result.state, "UNKNOWN");
        assert.equal(account.socket.sent.length, 1);
      }
      finally
      {
        await account.close();
      }
    });
  }

  test(`a ${chat} send goes out once`, async () =>
  {
    const account = await ConnectedAccount.open();
    try
    {
      for (const _ of [1, 2])
      {
        const result = await account.send(recipient, "once");
        assert.ok(result.response?.type === "send");
        assert.equal(result.response.result.state, "ACCEPTED");
      }
      assert.deepEqual(account.socket.sent.map(sent => sent.recipient), [recipient]);
    }
    finally
    {
      await account.close();
    }
  });
}

test("an attempt settles once", () =>
{
  const left = new SendAttempt();
  left.dispatch();
  assert.equal(left.cancel(), false);
  const cancelled = new SendAttempt();
  assert.equal(cancelled.cancel(), true);
  assert.equal(cancelled.cancel(), true);
  assert.throws(() => cancelled.dispatch(), SendCancelledError);
});
