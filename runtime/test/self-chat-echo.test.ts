import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Gateway } from "../src/application/gateway.ts";
import { SqlGatewayEventLog } from "../src/infrastructure/sql/event-log.ts";
import { migrateGatewayStorage, openGatewayStorage } from "../src/infrastructure/sql/storage.ts";
import { ControlledConnection } from "./support/controlled-connection.ts";
import { testSchemaSetting } from "./support/database-schema.ts";
const postgresUrl = process.env["GATEWAY_TEST_DATABASE_URL"];
if (!postgresUrl) throw new Error("Explicit isolated fixtures required");

test("the echo of a message the account sent is not received, while its owner's own self-chat message is", async () =>
{
  const configuration = {
    engine: "postgresql",
    url: postgresUrl,
    mode: "cluster",
    ...testSchemaSetting,
  } as const;
  await migrateGatewayStorage(configuration);
  const storage = await openGatewayStorage(configuration);
  const store = storage.workspace(randomUUID());
  const accountId = randomUUID();
  const socket = new ControlledConnection();
  const gateway = new Gateway(store, () => socket, {
    minimumDelayMs: 0,
    maximumDelayMs: 0,
    typingDelayMs: 0,
  });
  try
  {
    await store.createAccount(accountId);
    await gateway.start(accountId);
    // The account writes in its own chat, as Jarvix does in a personal account's self-chat.
    await gateway.send(accountId, {
      channel: "WHATSAPP",
      contentKind: "TEXT",
      senderAddress: "100@s.whatsapp.net",
      recipientAddress: "100@s.whatsapp.net",
      idempotencyKey: "self-chat-reply",
      text: "Pronto",
    });
    const nativeId = socket.sent[0]?.options.messageId;
    assert.ok(nativeId);
    const selfChat = {
      channel: "WHATSAPP" as const,
      contentKind: "TEXT" as const,
      receivingAddress: "100@s.whatsapp.net",
      chatAddress: "100@s.whatsapp.net",
      senderAddress: "100@s.whatsapp.net",
      mentionsReceiver: false,
      occurredAt: new Date().toISOString(),
    };
    // WhatsApp hands the sent message back as one of the account's own.
    await socket.events.received({ ...selfChat, channelMessageId: nativeId, text: "Pronto" }, "echo");
    // Its owner then types in the same chat from their phone.
    await socket.events.received(
      { ...selfChat, channelMessageId: "typed-by-owner", text: "vincula" },
      "typed",
    );
    const received = (await new SqlGatewayEventLog(store).after(accountId, 0, 100))
      .filter(event => event.type === "com.digows.whatsapp.message.received.v1");
    assert.deepEqual(
      received.map(event => JSON.stringify(event.data)).map(data => data.includes("typed-by-owner")),
      [true],
    );
  }
  finally
  {
    await gateway.close();
    await storage.close();
  }
});
