import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  AccountSchema,
  GatewayAccountResultSchema,
  GatewayCloudEventSchema,
  GatewayCommandResultSchema,
  GatewayQueryCloudEventSchema,
} from "../src/index.ts";

/**
 * Frozen payloads as each released gateway emits them, one directory per release. A consumer on the current contracts
 * must still read every one of them, so a gateway and its consumers can roll out in either order. Each new minor
 * release adds its own directory; a fixture is never edited once released.
 */
const compatibilityDirectory = join(import.meta.dirname, "compatibility");
const queryResultType = "com.digows.whatsapp.query.result.v1";

type ReleasedFixture = {
  readonly release: string;
  readonly name: string;
  readonly payload: unknown;
};

async function releasedFixtures(): Promise<readonly ReleasedFixture[]>
{
  const fixtures: ReleasedFixture[] = [];
  for (const release of (await readdir(compatibilityDirectory)).sort())
  {
    for (const name of (await readdir(join(compatibilityDirectory, release))).sort())
    {
      const payload: unknown = JSON.parse(
        await readFile(join(compatibilityDirectory, release, name), "utf8"),
      );
      fixtures.push({ release, name, payload });
    }
  }
  return fixtures;
}

function isQueryResult(payload: unknown): boolean
{
  return typeof payload === "object" && payload !== null && "type" in payload
    && payload.type === queryResultType;
}

test("the current contracts read every payload a released gateway emits", async () =>
{
  const fixtures = await releasedFixtures();
  assert.ok(fixtures.some(fixture => fixture.release === "4.3.0"));
  for (const fixture of fixtures)
  {
    const parsed = isQueryResult(fixture.payload)
      ? GatewayQueryCloudEventSchema.safeParse(fixture.payload)
      : GatewayCloudEventSchema.safeParse(fixture.payload);
    assert.ok(parsed.success, `${fixture.release}/${fixture.name}: ${parsed.error?.message ?? ""}`);
  }
});

test("a 4.3 account without the pairing keys reads both as null, in its event and its account.get result", async () =>
{
  const fixtures = await releasedFixtures();
  const updated = fixtures.find(fixture =>
    fixture.release === "4.3.0" && fixture.name === "account-updated.json"
  );
  const queried = fixtures.find(fixture =>
    fixture.release === "4.3.0" && fixture.name === "account-get-result.json"
  );
  assert.ok(updated && queried);
  const event = GatewayCloudEventSchema.parse(updated.payload);
  assert.equal(event.type, "com.digows.whatsapp.account.updated.v1");
  if (event.type !== "com.digows.whatsapp.account.updated.v1") return;
  assert.equal(event.data.expectedAddress, null);
  assert.equal(event.data.pairingCode, null);
  const result = GatewayQueryCloudEventSchema.parse(queried.payload).data.response;
  assert.equal(result?.type, "account.get");
  if (result?.type !== "account.get") return;
  assert.equal(result.result.expectedAddress, null);
  assert.equal(result.result.pairingCode, null);
});

test("an account with both keys keeps them, and the HTTP account result reads a 4.3 body", () =>
{
  const scope = {
    workspaceId: "019b2a10-0000-7000-8000-000000000001",
    accountId: "019b2a10-0000-7000-8000-000000000002",
  };
  const current = AccountSchema.parse({
    ...scope,
    state: "AWAITING_PAIRING",
    generation: 1,
    nativeJid: null,
    qr: "2@fixture",
    expectedAddress: "5511999990000",
    pairingCode: "ABCD1234",
  });
  assert.equal(current.expectedAddress, "5511999990000");
  assert.equal(current.pairingCode, "ABCD1234");
  const legacy = GatewayAccountResultSchema.parse({
    ...scope,
    apiVersion: "1",
    state: "CONNECTED",
    generation: 3,
    nativeJid: "5511999990000@s.whatsapp.net",
    qr: null,
  });
  assert.equal(legacy.expectedAddress, null);
  assert.equal(legacy.pairingCode, null);
  assert.equal(
    AccountSchema.safeParse({ ...current, unknownKey: true }).success,
    false,
    "the reader stays strict about keys no release emits",
  );
});

test("only a send refused by the daily limit says when to retry, so earlier consumers read every other result", async () =>
{
  const fixtures = await releasedFixtures();
  const command = (release: string, name: string) =>
  {
    const event = GatewayCloudEventSchema.parse(
      fixtures.find(fixture => fixture.release === release && fixture.name === name)?.payload,
    );
    if (event.type !== "com.digows.whatsapp.command.updated.v1") throw new Error("Command event required");
    return event.data;
  };
  for (const name of ["command-completed.json", "command-failed.json"])
  {
    const released = command("4.5.2", name);
    // Neither read nor written with a key that a strict 4.5.2 consumer would reject.
    assert.equal("retryAt" in released, false);
    assert.equal(
      GatewayCommandResultSchema.safeParse({ ...released, retryAt: "2026-12-21T00:00:00.000Z" }).success,
      false,
    );
  }
  const refused = command("4.6.0", "command-refused-daily-limit.json");
  assert.equal(refused.failure, "DAILY_LIMIT");
  assert.equal(refused.retryAt, "2026-12-21T00:00:00.000Z");
  const { retryAt: _retryAt, ...unsaid } = refused;
  assert.equal(GatewayCommandResultSchema.safeParse(unsaid).success, false);
});
