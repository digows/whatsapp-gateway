import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectedAccount, group } from "./support/connected-account.ts";

const person = "200@s.whatsapp.net";

/** WhatsApp's refusal as Baileys raises it: the code goes in `data`. */
function refusal(text: string, code: number): Error
{
  return Object.assign(new Error(text), { data: code });
}

for (
  const [name, failure, reason] of [
    ["WhatsApp does not describe", refusal("rate-overlimit", 429), "GROUP_UNAVAILABLE"],
    ["the account is not in", refusal("forbidden", 403), "NOT_IN_GROUP"],
  ] as const
)
{
  test(`a send to a group that ${name} is not sent, and the account stays connected`, async () =>
  {
    const account = await ConnectedAccount.open();
    try
    {
      account.socket.groupFailure = failure;
      await account.assertNotSent(await account.send(group, "refused"), "refused");
      assert.deepEqual(account.refusals(), [reason]);
      assert.doesNotMatch(JSON.stringify(account.logged), /120363000000000001|100@s/u);

      // The refusal is final for its key, even once WhatsApp answers; a new message goes out.
      account.socket.groupFailure = undefined;
      const repeated = await account.send(group, "refused");
      assert.ok(repeated.response?.type === "send");
      assert.equal(repeated.response.result.state, "FAILED");
      assert.deepEqual(account.socket.sent, []);
      const next = await account.send(group, "next");
      assert.ok(next.response?.type === "send");
      assert.equal(next.response.result.state, "ACCEPTED");
      assert.equal(account.socket.sent.length, 1);
    }
    finally
    {
      await account.close();
    }
  });
}

test("a metadata query that never answers ends the send as not sent", async () =>
{
  const account = await ConnectedAccount.open();
  try
  {
    account.socket.socket.groupMetadata = async () => new Promise(() => undefined);
    await account.assertNotSent(await account.send(group, "silent"), "silent");
    assert.deepEqual(account.refusals(), ["GROUP_UNAVAILABLE"]);
  }
  finally
  {
    await account.close();
  }
});

test("a group send goes out once and asks for the group once, before it starts", async () =>
{
  const account = await ConnectedAccount.open();
  try
  {
    const states: string[] = [];
    const query = account.socket.socket.groupMetadata;
    account.socket.socket.groupMetadata = async chatAddress =>
    {
      states.push((await account.store.operation(account.accountId, "group")).state);
      return query(chatAddress);
    };
    const result = await account.send(group, "group");
    assert.ok(result.response?.type === "send");
    assert.equal(result.response.result.state, "ACCEPTED");
    assert.deepEqual(states, ["PENDING"]);
    assert.deepEqual(account.socket.sent.map(({ recipient }) => recipient), [group]);
    await account.send(group, "group");
    assert.equal(account.socket.sent.length, 1);
    // Each send reads the group again: who is in it may have changed.
    await account.send(group, "second");
    assert.deepEqual(account.socket.groupQueries, [group, group]);
  }
  finally
  {
    await account.close();
  }
});

test("a private send asks for no group", async () =>
{
  const account = await ConnectedAccount.open();
  try
  {
    account.socket.groupFailure = refusal("forbidden", 403);
    const result = await account.send(person, "private");
    assert.ok(result.response?.type === "send");
    assert.equal(result.response.result.state, "ACCEPTED");
    assert.deepEqual(account.socket.groupQueries, []);
    assert.deepEqual(account.socket.sent.map(({ recipient }) => recipient), [person]);
  }
  finally
  {
    await account.close();
  }
});
