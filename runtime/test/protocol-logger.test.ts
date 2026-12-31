import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Writable } from "node:stream";
import { test } from "node:test";
import pino from "pino";
import { BaileysProtocolLogger } from "../src/infrastructure/baileys/protocol-logger.ts";

type ProtocolRecord = {
  event?: string;
  signal?: string;
  signalHash?: string;
  streamError?: {
    reason?: string;
    class?: string;
    type?: string;
    code?: string;
  };
};

type SignalSession = {
  indexInfo: { baseKey: Buffer; closed: number; used: number; created: number };
  currentRatchet: { rootKey: Buffer };
};

type SignalSessionRecord = {
  closeSession(session: SignalSession): void;
  openSession(session: SignalSession): void;
};

type SignalLibrary = {
  SessionRecord: new() => SignalSessionRecord;
};

/** The libsignal Baileys itself loads, so the test reaches the copy the gateway runs with its patch. */
function baileysSignalLibrary(): SignalLibrary
{
  const library: SignalLibrary = createRequire(import.meta.resolve("baileys"))("libsignal");
  return library;
}

function capture(): { logger: BaileysProtocolLogger; records: string[] }
{
  const records: string[] = [];
  const destination = new Writable({
    write(chunk, _encoding, callback)
    {
      records.push(chunk.toString());
      callback();
    },
  });
  return { logger: new BaileysProtocolLogger(pino({ level: "trace" }, destination)), records };
}

function parsed(record: string | undefined): ProtocolRecord
{
  assert.ok(record !== undefined);
  const value: ProtocolRecord = JSON.parse(record);
  return value;
}

test("a stream error logs the reason WhatsApp gave without its addresses or keys", () =>
{
  const { logger, records } = capture();
  const reasonNode = {
    tag: "conflict",
    attrs: { type: "device_removed", jid: "5511999999999:7@s.whatsapp.net" },
    content: [{ tag: "PRIVATE_CONTENT", attrs: {} }],
  };
  logger.error(
    { reasonNode, fullErrorNode: { tag: "stream:error", attrs: { code: "401" }, content: [reasonNode] } },
    "stream errored out",
  );
  const record = parsed(records.at(-1));
  assert.equal(record.event, "baileys_protocol");
  assert.equal(record.signal, "stream errored out");
  assert.equal(record.signalHash, undefined);
  assert.deepEqual(record.streamError, { reason: "conflict", type: "device_removed", code: "401" });
  assert.ok(!records.join("").includes("5511999999999"));
  assert.ok(!records.join("").includes("PRIVATE_"));
});

test("a stream error for a missing acknowledgement names the kind of stanza, never its id", () =>
{
  const { logger, records } = capture();
  const reasonNode = {
    tag: "ack",
    attrs: { class: "status", type: "media", id: "3APRIVATEID", participant: "5511999999999@s.whatsapp.net" },
  };
  logger.error(
    { reasonNode, fullErrorNode: { tag: "stream:error", attrs: {}, content: [reasonNode] } },
    "stream errored out",
  );
  assert.deepEqual(parsed(records.at(-1)).streamError, { reason: "ack", class: "status", type: "media" });
  assert.ok(!records.join("").includes("PRIVATE"));
  assert.ok(!records.join("").includes("5511999999999"));
});

test("a stream error keeps only short protocol names and drops anything else", () =>
{
  const { logger, records } = capture();
  logger.error(
    {
      reasonNode: { tag: "PRIVATE text with spaces", attrs: { type: "5511999999999@s.whatsapp.net" } },
      fullErrorNode: { tag: "stream:error", attrs: { code: "515" } },
    },
    "stream errored out",
  );
  assert.deepEqual(parsed(records.at(-1)).streamError, { code: "515" });
  logger.error({ unexpected: "PRIVATE_VALUE" }, "stream errored out");
  const bare = parsed(records.at(-1));
  assert.equal(bare.signal, "stream errored out");
  assert.equal(bare.streamError, undefined);
  assert.ok(!records.join("").includes("PRIVATE"));
  assert.ok(!records.join("").includes("5511999999999"));
});

test("libsignal never writes a session and its keys to the console", () =>
{
  const { SessionRecord } = baileysSignalLibrary();
  const written: unknown[][] = [];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const originals = methods.map((method) => console[method]);
  for (const method of methods)
  {
    console[method] = (...values: unknown[]) =>
    {
      written.push(values);
    };
  }
  try
  {
    const record = new SessionRecord();
    const session = {
      indexInfo: { baseKey: Buffer.from("PRIVATE_BASE_KEY"), closed: -1, used: 1, created: 1 },
      currentRatchet: { rootKey: Buffer.from("PRIVATE_ROOT_KEY") },
    };
    record.closeSession(session);
    record.closeSession(session);
    record.openSession(session);
  }
  finally
  {
    methods.forEach((method, index) =>
    {
      console[method] = originals[index]!;
    });
  }
  assert.ok(!JSON.stringify(written, (_key, value: unknown) => String(value)).includes("PRIVATE_"));
  assert.ok(written.every((values) => values.every((value) => typeof value === "string")));
});
