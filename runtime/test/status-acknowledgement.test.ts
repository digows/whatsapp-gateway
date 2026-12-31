import makeWASocket, { type BinaryNode, decodeBinaryNode, initAuthCreds, type WASocket } from "baileys";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import pino from "pino";
import { acknowledgeStatuses } from "../src/infrastructure/baileys/baileys-status-acknowledgement.ts";

type ServerSocket = { on(event: "message", listener: (frame: Buffer) => void): void };
type WebSocketServer = {
  on(event: "connection", listener: (socket: ServerSocket) => void): void;
  close(): void;
  clients: Set<{ terminate(): void }>;
};
type WebSocketLibrary = { WebSocketServer: new(options: { server: unknown }) => WebSocketServer };

type ConnectedSocket = {
  socket: WASocket;
  sent: () => Promise<BinaryNode[]>;
  records: string[];
  acknowledged: () => number;
  delivered: unknown[];
};

/** A real Baileys socket on a local server that never answers the handshake, so what it sends stays readable. */
async function connected(run: (connection: ConnectedSocket) => Promise<void>): Promise<void>
{
  const library: WebSocketLibrary = createRequire(import.meta.resolve("baileys"))("ws");
  const http = createServer();
  const server = new library.WebSocketServer({ server: http });
  const frames: Buffer[] = [];
  server.on("connection", (client) => client.on("message", (frame) => frames.push(frame)));
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const { port } = http.address() as AddressInfo;
  const records: string[] = [];
  const logger = pino(
    { level: "trace" },
    new Writable({
      write(chunk, _encoding, callback)
      {
        records.push(chunk.toString());
        callback();
      },
    }),
  );
  const creds = initAuthCreds();
  creds.me = { id: "5511000000001:7@s.whatsapp.net", name: "Test" };
  const socket = makeWASocket({
    auth: { creds, keys: { get: async () => ({}), set: async () => undefined } },
    waWebSocketUrl: `ws://127.0.0.1:${port}`,
    logger: pino({ level: "silent" }),
  });
  const delivered: unknown[] = [];
  socket.ev.on("messages.upsert", (update) => delivered.push(update));
  const acknowledged = acknowledgeStatuses(socket, logger);
  try
  {
    // The client's hello is the only frame of its own.
    while (frames.length === 0) await wait(5);
    await run({
      socket,
      acknowledged,
      delivered,
      records,
      sent: async () =>
      {
        await wait(100);
        return Promise.all(frames.slice(1).map((frame) => decodeBinaryNode(frame.subarray(3))));
      },
    });
  }
  finally
  {
    socket.end(undefined);
    for (const client of server.clients) client.terminate();
    server.close();
    http.close();
  }
}

const status: BinaryNode = {
  tag: "status",
  attrs: {
    id: "3APRIVATEID",
    from: "status@broadcast",
    participant: "100000000000000@lid",
    type: "media",
    t: "1767139200",
    offline: "2",
  },
  content: [{ tag: "enc", attrs: { type: "skmsg", v: "2" }, content: Buffer.from("PRIVATE_CONTENT") }],
};

test("a status is acknowledged once, and is neither delivered nor logged", { timeout: 20000 }, async () =>
{
  await connected(async ({ socket, sent, acknowledged, delivered, records }) =>
  {
    socket.ws.emit("CB:status", status);
    const [acknowledgement, ...others] = await sent();
    assert.deepEqual(others, []);
    assert.equal(acknowledgement?.tag, "ack");
    assert.deepEqual({ ...acknowledgement.attrs }, {
      id: "3APRIVATEID",
      to: "status@broadcast",
      class: "status",
      participant: "100000000000000@lid",
      type: "media",
    });
    assert.equal(acknowledged(), 1);
    socket.ws.emit("CB:status", { ...status, attrs: { ...status.attrs, id: "3AOTHER" } });
    assert.equal((await sent()).length, 2);
    assert.equal(acknowledged(), 2);
    assert.deepEqual(delivered, []);
    assert.equal(records.length, 1);
    assert.ok(records[0]?.includes("status_acknowledgement_started"));
    assert.ok(!records.join("").includes("PRIVATE"));
  });
});

test("no other stanza is acknowledged as a status", { timeout: 20000 }, async () =>
{
  await connected(async ({ socket, sent, acknowledged }) =>
  {
    socket.ws.emit("CB:receipt", {
      tag: "receipt",
      attrs: { id: "R1", from: "5511000000002@s.whatsapp.net" },
    });
    socket.ws.emit("CB:presence", { tag: "presence", attrs: { from: "5511000000002@s.whatsapp.net" } });
    const classes = (await sent()).map(({ attrs }) => attrs["class"]);
    assert.deepEqual(classes, ["receipt"]);
    assert.equal(acknowledged(), 0);
  });
});

test(
  "a failed acknowledgement is logged without the status and stops nothing",
  { timeout: 20000 },
  async () =>
  {
    await connected(async ({ socket, acknowledged, records }) =>
    {
      await socket.end(undefined);
      socket.ws.emit("CB:status", status);
      await wait(50);
      assert.equal(acknowledged(), 0);
      assert.equal(records.length, 1);
      assert.ok(records[0]?.includes("status_acknowledgement_failed"));
      assert.ok(!records[0]?.includes("PRIVATE"));
    });
  },
);
