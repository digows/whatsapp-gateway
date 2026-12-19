import { createMemoryState } from "@chat-adapter/state-memory";
import type {
  GatewayCloudEvent,
  GatewayObservedMessage,
  InboundMessage,
} from "@digows/whatsapp-gateway-contracts";
import { Chat, type Message, type Thread } from "chat";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { type GatewayAccountBinding, WhatsAppGatewayAdapter } from "../src/adapter.ts";
import {
  GatewayRemoteClient,
  type GatewayRemoteRequest,
  type GatewayRemoteResponse,
  type GatewayRemoteWire,
} from "../src/remote-client.ts";

/** A gateway wire that answers sends, presence and media reads of its own account, and records every request. */
class RecordingWire implements GatewayRemoteWire
{
  readonly requests: GatewayRemoteRequest[] = [];
  closed = false;
  async request(request: GatewayRemoteRequest): Promise<GatewayRemoteResponse>
  {
    this.requests.push(request);
    const identity = {
      workspaceId: request.workspaceId,
      accountId: request.accountId,
      requestId: request.requestId,
      apiVersion: "1" as const,
    };
    if (request.type === "send")
    {
      return {
        ...identity,
        type: "send",
        result: {
          workspaceId: request.workspaceId,
          accountId: request.accountId,
          key: request.message.idempotencyKey,
          digest: createHash("sha256").update(request.message.idempotencyKey).digest("hex"),
          nativeIds: [`native-${request.accountId}`],
          acceptedParts: 1,
          state: "ACCEPTED",
        },
      };
    }
    if (request.type === "presence") return { ...identity, type: "presence" };
    if (request.type === "media.read")
    {
      const bytes = Buffer.from(request.accountId);
      return {
        ...identity,
        type: "media.read",
        result: { encoding: "base64", bytes: bytes.toString("base64"), byteSize: bytes.byteLength },
      };
    }
    if (request.type === "history.message")
    {
      // The snapshot of a message this account just sent.
      return {
        ...identity,
        type: "history.message",
        result: {
          workspaceId: request.workspaceId,
          accountId: request.accountId,
          direction: "OUTBOUND",
          message: {
            channel: "WHATSAPP",
            receivingAddress: request.chatAddress,
            senderAddress: request.chatAddress,
            chatAddress: request.chatAddress,
            mentionsReceiver: false,
            channelMessageId: request.messageId,
            occurredAt: new Date().toISOString(),
            contentKind: "TEXT",
            text: "sent",
          },
          observedAt: new Date().toISOString(),
          timestampSource: "PROVIDER",
          edited: false,
          deleted: false,
        },
      };
    }
    throw new Error(`Unscripted gateway request ${request.type}`);
  }
  async close(): Promise<void>
  {
    this.closed = true;
  }
}

/** One registered account of the workspace: its own client, wire and native identity. */
interface FixtureAccount
{
  readonly accountId: string;
  readonly nativeJid: string;
  readonly wire: RecordingWire;
  readonly binding: GatewayAccountBinding;
}

function fixtureAccount(workspaceId: string, nativeJid: string): FixtureAccount
{
  const accountId = randomUUID();
  const wire = new RecordingWire();
  return {
    accountId,
    nativeJid,
    wire,
    binding: { client: new GatewayRemoteClient({ workspaceId, accountId }, wire), nativeJid },
  };
}

/** A workspace adapter serving two registered accounts, A and B. */
function twoAccounts()
{
  const workspaceId = randomUUID();
  const first = fixtureAccount(workspaceId, "5511900000001@s.whatsapp.net");
  const second = fixtureAccount(workspaceId, "5511900000002@s.whatsapp.net");
  const registered = new Map([[first.accountId, first.binding], [second.accountId, second.binding]]);
  const adapter = new WhatsAppGatewayAdapter({
    workspaceId,
    accounts: (accountId) => registered.get(accountId),
  });
  return { workspaceId, first, second, adapter };
}

function inbound(account: FixtureAccount, text: string): InboundMessage
{
  return {
    channel: "WHATSAPP",
    receivingAddress: account.nativeJid,
    senderAddress: "5511988887777@s.whatsapp.net",
    chatAddress: "5511988887777@s.whatsapp.net",
    mentionsReceiver: false,
    channelMessageId: randomUUID(),
    occurredAt: new Date().toISOString(),
    contentKind: "TEXT",
    text,
  };
}

function receivedEvent(workspaceId: string, accountId: string, message: InboundMessage): GatewayCloudEvent
{
  return {
    specversion: "1.0",
    id: randomUUID(),
    source: "urn:digows:whatsapp-gateway",
    subject: `accounts/${accountId}`,
    time: new Date().toISOString(),
    datacontenttype: "application/json",
    workspaceid: workspaceId,
    accountid: accountId,
    sequence: 1,
    type: "com.digows.whatsapp.message.received.v1",
    data: { workspaceId, accountId, message },
  };
}

function observed(
  workspaceId: string,
  account: FixtureAccount,
  message: InboundMessage,
): GatewayObservedMessage
{
  return {
    workspaceId,
    accountId: account.accountId,
    direction: "INBOUND",
    message,
    observedAt: new Date().toISOString(),
    timestampSource: "PROVIDER",
    edited: false,
    deleted: false,
  };
}

test("a thread id encoded by 4.3.0 decodes unchanged and encodes to the same bytes", () =>
{
  const workspaceId = "4f0e2a1c-6b3d-4e8f-9a7b-1c2d3e4f5a6b";
  const accountId = "8a9b0c1d-2e3f-4a5b-8c6d-7e8f9a0b1c2d";
  const binding = {
    client: new GatewayRemoteClient({ workspaceId, accountId }, new RecordingWire()),
    nativeJid: "5511900000001@s.whatsapp.net",
  };
  const pinned = "whatsapp-gateway:"
    + "WyI0ZjBlMmExYy02YjNkLTRlOGYtOWE3Yi0xYzJkM2U0ZjVhNmIiLCI4YTliMGMxZC0yZTNmLTRhNWItOGM2ZC03ZThmOWEwYjFjMmQiLCI1"
    + "NTExOTk5OTkwMDAwQHMud2hhdHNhcHAubmV0Il0";
  const thread = { workspaceId, accountId, chatId: "5511999990000@s.whatsapp.net" };
  const workspace = new WhatsAppGatewayAdapter({
    workspaceId,
    accounts: (id) => id === accountId ? binding : undefined,
  });
  const single = new WhatsAppGatewayAdapter({ workspaceId, accountId, ...binding });
  for (const adapter of [workspace, single])
  {
    assert.deepEqual(adapter.decodeThreadId(pinned), thread);
    assert.equal(adapter.encodeThreadId(thread), pinned);
    assert.equal(adapter.name, "whatsapp-gateway");
  }
});

test("one workspace adapter encodes and decodes the threads of each of its accounts", () =>
{
  const { workspaceId, first, second, adapter } = twoAccounts();
  for (const account of [first, second])
  {
    const thread = { workspaceId, accountId: account.accountId, chatId: "5511988887777@s.whatsapp.net" };
    const encoded = adapter.encodeThreadId(thread);
    assert.ok(encoded.startsWith("whatsapp-gateway:"));
    assert.deepEqual(adapter.decodeThreadId(encoded), thread);
    assert.equal(adapter.channelIdFromThreadId(encoded), encoded);
  }
  assert.notEqual(
    adapter.encodeThreadId({
      workspaceId,
      accountId: first.accountId,
      chatId: "5511988887777@s.whatsapp.net",
    }),
    adapter.encodeThreadId({
      workspaceId,
      accountId: second.accountId,
      chatId: "5511988887777@s.whatsapp.net",
    }),
  );
});

test("each account's sends, typing and media reach that account's own client with its own identity", async () =>
{
  const { workspaceId, first, second, adapter } = twoAccounts();
  for (const account of [first, second])
  {
    const thread = adapter.encodeThreadId({
      workspaceId,
      accountId: account.accountId,
      chatId: "5511988887777@s.whatsapp.net",
    });
    const before = account.wire.requests.length;
    const sent = await adapter.executeWithKey(thread, {
      channel: "WHATSAPP",
      senderAddress: account.nativeJid,
      recipientAddress: "5511988887777@s.whatsapp.net",
      idempotencyKey: randomUUID(),
      contentKind: "TEXT",
      text: "Olá",
    });
    assert.equal(sent.accountId, account.accountId);
    await adapter.startTyping(thread);
    const message = adapter.parseMessage(observed(workspaceId, account, {
      channel: "WHATSAPP",
      receivingAddress: account.nativeJid,
      senderAddress: "5511988887777@s.whatsapp.net",
      chatAddress: "5511988887777@s.whatsapp.net",
      mentionsReceiver: false,
      channelMessageId: randomUUID(),
      occurredAt: new Date().toISOString(),
      contentKind: "IMAGE",
      media: { sourceId: "opaque-source", contentType: "image/jpeg" },
    }));
    assert.equal(message.threadId, thread);
    const attachment = message.attachments[0];
    assert.ok(attachment?.fetchData);
    assert.equal(Buffer.from(new Uint8Array(await attachment.fetchData())).toString(), account.accountId);
    const { fetchData: _fetched, ...retained } = attachment;
    const rehydrated = adapter.rehydrateAttachment(retained);
    assert.ok(rehydrated.fetchData);
    assert.equal(Buffer.from(new Uint8Array(await rehydrated.fetchData())).toString(), account.accountId);
    const requests = account.wire.requests.slice(before);
    assert.deepEqual(requests.map((request) => request.type), [
      "send",
      "presence",
      "media.read",
      "media.read",
    ]);
    assert.ok(requests.every((request) => request.accountId === account.accountId));
    const send = requests[0];
    assert.ok(send?.type === "send");
    assert.equal(send.message.senderAddress, account.nativeJid);
  }
  // Neither account's wire saw a request of the other.
  assert.ok(first.wire.requests.every((request) => request.accountId === first.accountId));
  assert.ok(second.wire.requests.every((request) => request.accountId === second.accountId));
  // Another account's identity is not this thread's sender.
  const firstThread = adapter.encodeThreadId({
    workspaceId,
    accountId: first.accountId,
    chatId: "5511988887777@s.whatsapp.net",
  });
  await assert.rejects(
    adapter.executeWithKey(firstThread, {
      channel: "WHATSAPP",
      senderAddress: second.nativeJid,
      recipientAddress: "5511988887777@s.whatsapp.net",
      idempotencyKey: randomUUID(),
      contentKind: "TEXT",
      text: "Olá",
    }),
    /correlation/,
  );
});

test("a message received on account B reaches the chat on B's thread, and its reply goes out from B", async () =>
{
  const { workspaceId, first, second, adapter } = twoAccounts();
  const chat = new Chat({ userName: "agent", adapters: { whatsapp: adapter }, state: createMemoryState() });
  const received: [Thread, Message][] = [];
  chat.onDirectMessage(async (thread, message) =>
  {
    received.push([thread, message]);
    await thread.post("Recebido");
  });
  await chat.initialize();
  try
  {
    const message = inbound(second, "Oi");
    await adapter.processGatewayEvent(receivedEvent(workspaceId, second.accountId, message));
    assert.equal(received.length, 1);
    const [thread, delivered] = received[0] ?? [];
    assert.ok(thread && delivered);
    assert.deepEqual(adapter.decodeThreadId(thread.id), {
      workspaceId,
      accountId: second.accountId,
      chatId: message.chatAddress,
    });
    assert.equal(delivered.author.isMe, false);
    assert.deepEqual(second.wire.requests.map((request) => request.type), ["send", "history.message"]);
    const reply = second.wire.requests[0];
    assert.ok(reply?.type === "send");
    assert.equal(reply.message.senderAddress, second.nativeJid);
    assert.deepEqual(first.wire.requests, []);
  }
  finally
  {
    await chat.shutdown();
  }
});

test("an account the workspace adapter does not know is refused, with no fallback to another account", async () =>
{
  const { workspaceId, first, second, adapter } = twoAccounts();
  const unknown = fixtureAccount(workspaceId, "5511900000009@s.whatsapp.net");
  const chat = new Chat({ userName: "agent", adapters: { whatsapp: adapter }, state: createMemoryState() });
  await chat.initialize();
  try
  {
    const thread = { workspaceId, accountId: unknown.accountId, chatId: "5511988887777@s.whatsapp.net" };
    assert.throws(() => adapter.encodeThreadId(thread), /not a registered account/);
    const foreign = new WhatsAppGatewayAdapter({
      workspaceId,
      accountId: unknown.accountId,
      ...unknown.binding,
    });
    assert.throws(() => adapter.decodeThreadId(foreign.encodeThreadId(thread)), /not a registered account/);
    assert.throws(
      () => adapter.parseMessage(observed(workspaceId, unknown, inbound(unknown, "Oi"))),
      /not a registered account/,
    );
    await assert.rejects(
      adapter.processGatewayEvent(receivedEvent(workspaceId, unknown.accountId, inbound(unknown, "Oi"))),
      /not a registered account/,
    );
    assert.throws(
      () => adapter.encodeThreadId({ ...thread, workspaceId: randomUUID(), accountId: first.accountId }),
      /scope/,
    );
    assert.deepEqual([first.wire.requests, second.wire.requests, unknown.wire.requests], [[], [], []]);
  }
  finally
  {
    await chat.shutdown();
  }
});

test("a workspace adapter leaves its accounts' clients to their owner when it disconnects", async () =>
{
  const { first, second, adapter } = twoAccounts();
  await adapter.disconnect();
  assert.deepEqual([first.wire.closed, second.wire.closed], [false, false]);
});

test("a message the account sent into its own chat is observed as its own, while its owner's is not", () =>
{
  const { workspaceId, first, adapter } = twoAccounts();
  const selfChat: InboundMessage = {
    ...inbound(first, "lembrete"),
    senderAddress: first.nativeJid,
    chatAddress: first.nativeJid,
  };
  const typed = adapter.parseMessage(observed(workspaceId, first, selfChat));
  assert.equal(typed.author.isMe, false);
  const sent = adapter.parseMessage({ ...observed(workspaceId, first, selfChat), direction: "OUTBOUND" });
  assert.equal(sent.author.isMe, true);
  assert.equal(sent.author.isBot, true);
});
