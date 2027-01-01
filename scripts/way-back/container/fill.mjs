// A synthetic workspace, as large as a busy one, in the old gateway's SQLite file.
import Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID } from "node:crypto";
const [file, workspaceId, accountId, number, bucketUrl, destinationId] = process.argv.slice(2);
const db = new Database(file);
const text = n => randomBytes(n / 2).toString("hex");
const run = (table, row) =>
  db.prepare(
    `INSERT INTO ${table}(${Object.keys(row).join(",")}) VALUES(${
      Object.keys(row).map(() => "?").join(",")
    })`,
  ).run(...Object.values(row));
const scope = { workspace_id: workspaceId, account_id: accountId };
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const encode = (chatId, messageId, partId) =>
  `gateway-media:${chatId ? 2 : 1}:`
  + Buffer.from(JSON.stringify({ workspaceId, accountId, messageId, partId, ...(chatId ? { chatId } : {}) }))
    .toString("base64url");
const mediaChat = "5511000000077@s.whatsapp.net";
// Media already stored, with its file in the bucket: small and large, with and without a file name, and both source formats.
const stored = Array.from({ length: 60 }, (_, n) =>
{
  const id = `MEDIA${n}`,
    document = n % 3 === 0,
    chatId = n % 7 === 0 ? undefined : mediaChat,
    bytes = randomBytes(n % 20 === 0 ? 3000000 : 1000 + n * 3000);
  const chatPath = chatId ? `${sha256(chatId)}/` : "";
  const reference = {
    storageKey: `media/whatsapp/${workspaceId}/${accountId}/${chatPath}${id}/0`,
    contentType: document ? "application/pdf" : "image/jpeg",
    byteSize: bytes.length,
    ...(document ? { fileName: `relatório ação ${n}.pdf` } : {}),
  };
  const part = {
    mimetype: reference.contentType,
    fileLength: bytes.length,
    ...(document ? { fileName: reference.fileName } : {}),
  };
  return {
    id,
    bytes,
    reference,
    sourceId: encode(chatId, id, "0"),
    native: document ? { documentMessage: part } : { imageMessage: part },
    kind: document ? "FILE" : "IMAGE",
  };
});
// Media nobody read yet. Its bytes are inside the message, so a gateway stores it on the first read without WhatsApp.
const unread = Array.from({ length: 3 }, (_, n) =>
{
  const id = `UNREAD${n}`, bytes = randomBytes(5000 + n);
  return {
    id,
    bytes,
    sourceId: encode(mediaChat, id, "thumbnail"),
    native: {
      extendedTextMessage: {
        text: `link ${n}`,
        jpegThumbnail: { type: "Buffer", data: bytes.toString("base64") },
      },
    },
  };
});
for (const { bytes, reference } of stored)
{
  const response = await fetch(`${bucketUrl}/${reference.storageKey}`, {
    method: "PUT",
    body: bytes,
    headers: {
      "content-type": reference.contentType,
      ...(reference.fileName
        ? { "x-amz-meta-originalfilename": encodeURIComponent(reference.fileName) }
        : {}),
    },
  });
  if (!response.ok) throw new Error(`The bucket refused a file: ${response.status}`);
}
db.transaction(() =>
{
  run("account", {
    workspace_id: workspaceId,
    id: accountId,
    state: "STOPPED",
    generation: 7,
    native_jid: `${number}@s.whatsapp.net`,
    expected_address: number,
  });
  run("authentication", {
    ...scope,
    category: "credentials",
    key_id: "default",
    serialized_value: JSON.stringify({
      me: { id: `${number}@s.whatsapp.net` },
      account: { details: text(200) },
      noiseKey: text(64),
    }),
  });
  for (let i = 0; i < 1500; i++)
  {
    run("authentication", {
      ...scope,
      category: i % 3 ? "session" : "pre-key",
      key_id: `key-${i}`,
      serialized_value: JSON.stringify({ key: text(600), "spacing": "ação ✓" }),
    });
  }
  for (let i = 0; i < 1500; i++)
  {
    run("operation", {
      ...scope,
      key: `old-${i}`,
      digest: createHash("sha256").update(`old-${i}`).digest("hex"),
      native_ids: JSON.stringify([`OLD${i}`]),
      accepted_parts: 1,
      state: "ACCEPTED",
    });
  }
  const last = 4300 + stored.length + unread.length;
  const receive = (i, messageId, chat, content, native) =>
  {
    const at = new Date(Date.now() - (last - i) * 60000).toISOString();
    const message = {
      channel: "WHATSAPP",
      receivingAddress: `${number}@s.whatsapp.net`,
      chatAddress: chat,
      senderAddress: chat,
      mentionsReceiver: false,
      channelMessageId: messageId,
      occurredAt: at,
      ...content,
    };
    run("event", {
      ...scope,
      id: sha256(messageId),
      message: JSON.stringify(message),
      native,
      kind: "MESSAGE",
      error_name: null,
      created_at: at,
    });
    run("message_snapshot", {
      ...scope,
      chat_address: chat,
      message_id: messageId,
      sender_address: chat,
      position: i,
      direction: "INBOUND",
      message: JSON.stringify(message),
      native,
      occurred_at: at,
      observed_at: at,
      timestamp_source: "PROVIDER",
      edited: 0,
      deleted: 0,
    });
    const id = randomUUID();
    run("public_event", {
      ...scope,
      id,
      sequence: i,
      created_at: at,
      envelope: JSON.stringify({
        specversion: "1.0",
        id,
        source: "urn:digows:whatsapp-gateway",
        type: "com.digows.whatsapp.message.received.v1",
        subject: `accounts/${accountId}`,
        time: at,
        datacontenttype: "application/json",
        workspaceid: workspaceId,
        accountid: accountId,
        sequence: i,
        data: { workspaceId, accountId, message },
      }),
    });
  };
  for (let i = 1; i <= 4300; i++)
  {
    receive(i, `IN${i}`, `55110${String(i % 40).padStart(8, "0")}@s.whatsapp.net`, {
      contentKind: "TEXT",
      text: text(300),
    }, JSON.stringify({ key: { id: `IN${i}` }, body: text(1500) }));
  }
  for (const [n, item] of [...stored, ...unread].entries())
  {
    const content = item.reference
      ? {
        contentKind: item.kind,
        media: {
          sourceId: item.sourceId,
          contentType: item.reference.contentType,
          byteSize: item.reference.byteSize,
          ...(item.reference.fileName ? { fileName: item.reference.fileName } : {}),
        },
      }
      : { contentKind: "TEXT", text: item.native.extendedTextMessage.text };
    receive(
      4301 + n,
      item.id,
      mediaChat,
      content,
      JSON.stringify({ key: { id: item.id, remoteJid: mediaChat, fromMe: false }, message: item.native }),
    );
    if (item.reference)
    {
      run("media", { ...scope, source_id: item.sourceId, reference: JSON.stringify(item.reference) });
    }
  }
  // What happened to messages sent: each status is a row.
  for (let n = 0; n < 300; n++)
  {
    for (const status of ["SERVER_ACK", "DELIVERY_ACK", "READ"].slice(0, 1 + n % 3))
    {
      run("delivery", {
        ...scope,
        message_id: `OLD${n}`,
        status,
        chat_address: n % 10 ? mediaChat : null,
        observed_at: new Date(Date.now() - n * 61001).toISOString(),
      });
    }
  }
  // One subscription the configuration still has and one it dropped, with deliveries in every state.
  const destinations = [[destinationId, 1], [randomUUID(), 0]];
  for (const [id, enabled] of destinations)
  {
    run("webhook_destination", {
      ...scope,
      id,
      url: `https://webhook.invalid/${id}?a=ação`,
      secret: text(64),
      enabled,
      delivery_lifetime_ms: 86400000,
    });
  }
  const events = db.prepare(
    "SELECT id, sequence, envelope FROM public_event ORDER BY sequence DESC LIMIT 200",
  ).all();
  const states = {
    PENDING: [0, null, null],
    RETRYING: [3, 503, "HTTP_ERROR"],
    DELIVERING: [1, null, null],
    SUCCEEDED: [1, 204, null],
    EXHAUSTED: [12, null, "NETWORK_ERROR"],
    EXPIRED: [5, null, "TIMEOUT"],
  };
  for (const [id] of destinations)
  {
    for (const [n, event] of events.entries())
    {
      const name = Object.keys(states)[n % 6],
        [attempts, last_status, failure] = states[name],
        at = offset => new Date(Date.now() + offset).toISOString();
      run("webhook_delivery", {
        ...scope,
        destination_id: id,
        event_id: event.id,
        event_sequence: event.sequence,
        body: event.envelope,
        state: name === "RETRYING" ? "PENDING" : name,
        attempts,
        next_attempt_at: at(n * 1000),
        expires_at: at(name === "EXPIRED" ? -60000 : 86400000),
        terminal_at: ["SUCCEEDED", "EXHAUSTED", "EXPIRED"].includes(name) ? at(-n * 1001) : null,
        claim_token: name === "DELIVERING" ? randomUUID() : null,
        lease_until: name === "DELIVERING" ? at(5000) : null,
        last_status,
        failure,
      });
    }
  }
})();
db.pragma("wal_checkpoint(TRUNCATE)");
console.log(
  JSON.stringify({
    bytes: db.pragma("page_count", { simple: true }) * db.pragma("page_size", { simple: true }),
    stored: stored.map(v => ({ sourceId: v.sourceId, sha256: sha256(v.bytes) })),
    unread: unread.map(v => ({ sourceId: v.sourceId, sha256: sha256(v.bytes) })),
  }),
);
db.close();
