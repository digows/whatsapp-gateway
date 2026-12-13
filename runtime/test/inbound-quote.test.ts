import { InboundMessageSchema, OutboundMessageSchema } from "@digows/whatsapp-gateway-contracts";
import { proto, type WAMessage } from "baileys";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type InboundContentContext,
  inboundMessageContext,
} from "../src/infrastructure/baileys/baileys-inbound-content.ts";

const vcard =
  "BEGIN:VCARD\nVERSION:3.0\nFN:Carlos Eletricista\nTEL;type=CELL;waid=5545999887766:+55 45 99988-7766\nEND:VCARD";

function replying(quotedMessage: proto.IMessage): InboundContentContext
{
  const message: WAMessage = {
    key: { id: "reply", remoteJid: "200@s.whatsapp.net", fromMe: false },
    messageTimestamp: 1234,
    message: {
      extendedTextMessage: {
        text: "fala com ele",
        contextInfo: {
          stanzaId: "quoted",
          participant: "300@s.whatsapp.net",
          quotedMessage,
        },
      },
    },
  };
  return {
    accountId: "account",
    workspaceId: "workspace",
    message,
    receivingAddress: "100@s.whatsapp.net",
    address: (jid) => Promise.resolve(jid ?? ""),
    cachedMessage: () => undefined,
  };
}

test("a quote carries the text, contact cards and location it quotes, one level only", async () =>
{
  assert.deepEqual(
    (await inboundMessageContext(replying({
      extendedTextMessage: {
        text: "Orçamento R$ 200",
        contextInfo: { stanzaId: "deeper", quotedMessage: { conversation: "never carried" } },
      },
    }))).quotedMessage,
    {
      channelMessageId: "quoted",
      senderAddress: "300@s.whatsapp.net",
      content: { contentKind: "TEXT", text: "Orçamento R$ 200" },
    },
  );
  assert.deepEqual(
    (await inboundMessageContext(replying({ contactMessage: { displayName: "Carlos Eletricista", vcard } })))
      .quotedMessage?.content,
    { contentKind: "CONTACTS", contacts: [{ displayName: "Carlos Eletricista", vcard }] },
  );
  assert.equal(
    (await inboundMessageContext(
      replying({ locationMessage: { degreesLatitude: -25.4, degreesLongitude: -49.2 } }),
    ))
      .quotedMessage?.content?.contentKind,
    "LOCATION",
  );
});

test("a quote carries its media by kind and caption only, and no content it cannot hold", async () =>
{
  assert.deepEqual(
    (await inboundMessageContext(
      replying({ imageMessage: { mimetype: "image/jpeg", caption: "O vazamento" } }),
    ))
      .quotedMessage?.content,
    { contentKind: "IMAGE", caption: "O vazamento" },
  );
  assert.deepEqual(
    (await inboundMessageContext(replying({ audioMessage: { mimetype: "audio/ogg", ptt: true } })))
      .quotedMessage
      ?.content,
    { contentKind: "AUDIO" },
  );
  // A card without its vCard and a poll carry the quote's reference alone.
  for (
    const quoted of [
      { contactMessage: { displayName: "Sem vCard" } },
      { pollCreationMessage: { name: "Qual dia?", options: [{ optionName: "Segunda" }] } },
    ]
  )
  {
    assert.deepEqual((await inboundMessageContext(replying(quoted))).quotedMessage, {
      channelMessageId: "quoted",
      senderAddress: "300@s.whatsapp.net",
    });
  }
});

test("a received message accepts the quoted content while an outbound quote stays a reference", () =>
{
  const parsed = InboundMessageSchema.parse({
    channel: "WHATSAPP",
    receivingAddress: "100@s.whatsapp.net",
    chatAddress: "200@s.whatsapp.net",
    senderAddress: "200@s.whatsapp.net",
    mentionsReceiver: false,
    channelMessageId: "reply",
    occurredAt: "2026-12-13T12:00:00.000Z",
    contentKind: "TEXT",
    text: "fala com ele",
    quotedMessage: {
      channelMessageId: "quoted",
      content: { contentKind: "CONTACTS", contacts: [{ displayName: "Carlos Eletricista", vcard }] },
    },
  });
  assert.equal(
    "quotedMessage" in parsed ? parsed.quotedMessage?.content?.contentKind : undefined,
    "CONTACTS",
  );
  assert.equal(
    OutboundMessageSchema.safeParse({
      channel: "WHATSAPP",
      senderAddress: "100@s.whatsapp.net",
      recipientAddress: "200@s.whatsapp.net",
      idempotencyKey: "quote",
      contentKind: "TEXT",
      text: "reply",
      quotedMessage: { channelMessageId: "quoted", content: { contentKind: "TEXT", text: "forged" } },
    }).success,
    false,
  );
});
