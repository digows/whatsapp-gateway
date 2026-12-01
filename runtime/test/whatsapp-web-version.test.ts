import type { WAVersion } from "baileys";
import assert from "node:assert/strict";
import test from "node:test";
import pino from "pino";
import {
  type WhatsAppWebVersionFetch,
  WhatsAppWebVersionSource,
} from "../src/infrastructure/baileys/whatsapp-web-version.ts";

const hourMs = 60 * 60 * 1000;
const current: WAVersion = [2, 3000, 1056616254];
const newer: WAVersion = [2, 3000, 1056700000];

interface ScriptedRead
{
  readonly version?: WAVersion;
}

/** Answers each read in order: a version is the revision WhatsApp Web published, none is an unavailable read. */
function scriptedFetch(reads: readonly ScriptedRead[])
{
  const signals: AbortSignal[] = [];
  let call = 0;
  const fetchVersion: WhatsAppWebVersionFetch = async options =>
  {
    if (options.signal) signals.push(options.signal);
    const read = reads[call++];
    if (read === undefined) throw new Error("Unexpected WhatsApp Web version read");
    return read.version === undefined
      ? { version: [2, 3000, 1043857760], isLatest: false, error: new Error("sw.js unavailable") }
      : { version: read.version, isLatest: true };
  };
  return { fetchVersion, signals, calls: () => call };
}

test("reports the revision WhatsApp Web publishes and shares it for six hours", async () =>
{
  let now = 0;
  const reads = scriptedFetch([{ version: current }, { version: newer }]);
  const source = new WhatsAppWebVersionSource(pino({ level: "silent" }), reads.fetchVersion, () => now);
  const [first, second] = await Promise.all([source.current(), source.current()]);
  assert.deepEqual(first, current);
  assert.deepEqual(second, current);
  assert.equal(reads.calls(), 1);
  assert.equal(reads.signals.length, 1);
  now = 6 * hourMs - 1;
  assert.deepEqual(await source.current(), current);
  assert.equal(reads.calls(), 1);
  now = 6 * hourMs;
  assert.deepEqual(await source.current(), newer);
  assert.equal(reads.calls(), 2);
});

test("keeps the last revision read when WhatsApp Web is unavailable and reads again on the next socket", async () =>
{
  let now = 0;
  const reads = scriptedFetch([{ version: current }, {}, { version: newer }]);
  const source = new WhatsAppWebVersionSource(pino({ level: "silent" }), reads.fetchVersion, () => now);
  assert.deepEqual(await source.current(), current);
  now = 7 * hourMs;
  assert.deepEqual(await source.current(), current);
  assert.deepEqual(await source.current(), newer);
  assert.equal(reads.calls(), 3);
});

test("leaves the Baileys default in place when no revision was ever read", async () =>
{
  const reads = scriptedFetch([{}, {}]);
  const source = new WhatsAppWebVersionSource(pino({ level: "silent" }), reads.fetchVersion, () => 0);
  assert.equal(await source.current(), undefined);
  assert.equal(await source.current(), undefined);
  assert.equal(reads.calls(), 2);
});
