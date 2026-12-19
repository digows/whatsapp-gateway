import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import pino from "pino";
import { Gateway } from "../src/application/gateway.ts";
import { BaileysConnection } from "../src/infrastructure/baileys/baileys-connection.ts";
import { PostgresGatewayStore } from "../src/infrastructure/postgres/gateway-store.ts";
import { NativeSocketFixture } from "./support/native-socket.ts";

const url = process.env["GATEWAY_TEST_DATABASE_URL"];
if (!url) throw new Error("Owned disposable database required");
const store = new PostgresGatewayStore(url, randomUUID());
after(async () =>
{
  await store.close();
});

/** A gateway over native socket fixtures whose every log line, from the gateway and the socket, is kept. */
function pairingGateway(pairingTimeoutMs = 30000, workspace: PostgresGatewayStore = store)
{
  const lines: string[] = [];
  const logger = pino({ level: "trace" }, {
    write: (line: string) =>
    {
      lines.push(line);
    },
  });
  const sockets: NativeSocketFixture[] = [];
  const connections: BaileysConnection[] = [];
  const gateway = new Gateway(
    workspace,
    (_account, lease) =>
    {
      const connection = new BaileysConnection(
        workspace,
        lease,
        null,
        configuration =>
        {
          const socket = new NativeSocketFixture(configuration);
          sockets.push(socket);
          return socket.socket;
        },
        pairingTimeoutMs,
        10000,
        logger,
      );
      connections.push(connection);
      return connection;
    },
    {},
    undefined,
    logger,
  );
  const drain = async (): Promise<void> =>
  {
    for (const connection of connections) await connection.drainEvents();
  };
  return { gateway, sockets, lines, drain };
}

// The owner typed 5511999998888 (13 digits); WhatsApp resolves that mobile to 551199998888, without the ninth digit.
const typed = "5511999998888";
const resolved = "551199998888";

test("an expected number gets one pairing code, published with the QR and never logged, and pairs to CONNECTED", async () =>
{
  const accountId = randomUUID();
  const registered = await store.registerAccount(accountId, resolved);
  assert.equal(registered.expectedAddress, resolved);
  assert.equal(registered.pairingCode, null);
  const { gateway, sockets, lines, drain } = pairingGateway();
  try
  {
    await gateway.start(accountId);
    const first = sockets[0];
    assert.ok(first);
    first.events.emit("connection.update", { qr: "first-qr" });
    first.events.emit("connection.update", { qr: "rotated-qr" });
    await drain();
    assert.deepEqual(first.pairingCodeRequests, [resolved]);
    const awaiting = await store.account(accountId);
    assert.equal(awaiting.state, "AWAITING_PAIRING");
    assert.equal(awaiting.pairingCode, first.pairingCode);
    assert.match(awaiting.qr ?? "", /^data:image\/png;base64,/u);

    // WhatsApp pairs the resolved number on a device of the phone, then asks for the restart.
    first.pair(`${resolved}:4@s.whatsapp.net`);
    first.update("close", 515);
    await drain();
    const restarted = sockets[1];
    assert.ok(restarted);
    restarted.update("open");
    await drain();
    const connected = await store.account(accountId);
    assert.equal(connected.state, "CONNECTED");
    assert.equal(connected.nativeJid, `${resolved}@s.whatsapp.net`);
    assert.equal(connected.pairingCode, null);
    assert.equal(connected.qr, null);
    assert.ok(lines.length > 0);
    assert.ok(lines.every(line => !line.includes(first.pairingCode)));
  }
  finally
  {
    await gateway.close();
  }
});

test("a failed pairing code request leaves the QR published, asks once per socket and never fails the account", async () =>
{
  const accountId = randomUUID();
  await store.registerAccount(accountId, resolved);
  const { gateway, sockets, lines, drain } = pairingGateway();
  try
  {
    await gateway.start(accountId);
    const first = sockets[0];
    assert.ok(first);
    first.pairingCodeFailure = new Error("rate-overlimit");
    first.events.emit("connection.update", { qr: "first-qr" });
    first.events.emit("connection.update", { qr: "rotated-qr" });
    await drain();
    assert.deepEqual(first.pairingCodeRequests, [resolved]);
    const awaiting = await store.account(accountId);
    assert.equal(awaiting.state, "AWAITING_PAIRING");
    assert.equal(awaiting.pairingCode, null);
    assert.match(awaiting.qr ?? "", /^data:image\/png;base64,/u);
    assert.equal(sockets.length, 1);
    assert.ok(lines.some(line => line.includes("pairing_code_failed")));
    assert.ok(lines.every(line => !line.includes("socket_event_failed")));
  }
  finally
  {
    await gateway.close();
  }
});

test("a phone that pairs another number is logged out before CONNECTED, and nothing it receives is kept", async () =>
{
  const accountId = randomUUID();
  // The typed form, not the resolved one: the paired JID differs, which is why a caller resolves the number first.
  await store.registerAccount(accountId, typed);
  const { gateway, sockets, lines, drain } = pairingGateway();
  try
  {
    await gateway.start(accountId);
    const first = sockets[0];
    assert.ok(first);
    first.events.emit("connection.update", { qr: "qr" });
    await drain();
    assert.deepEqual(first.pairingCodeRequests, [typed]);
    first.pair(`${resolved}:4@s.whatsapp.net`);
    first.update("close", 515);
    await drain();
    const restarted = sockets[1];
    assert.ok(restarted);
    restarted.update("open");
    restarted.events.emit("messages.upsert", {
      messages: [{
        key: { id: "from-another-number", remoteJid: "200@s.whatsapp.net" },
        messageTimestamp: 1234,
        message: { conversation: "Hello" },
      }],
    });
    await drain();
    assert.equal(restarted.loggedOut, true);
    const refused = await store.account(accountId);
    assert.equal(refused.state, "LOGGED_OUT");
    assert.equal(refused.nativeJid, null);
    assert.equal(refused.pairingCode, null);
    assert.equal(await store.readAuthentication(accountId, "credentials", "default"), null);
    await assert.rejects(store.native(accountId, "from-another-number"));
    assert.ok(lines.some(line => line.includes("socket_identity_mismatch")));
    assert.ok(lines.every(line => !line.includes("\"CONNECTED\"")));
  }
  finally
  {
    await gateway.close();
  }
});

test("a pairing code request alone is not a pairing: the next start registers again instead of logging in", async () =>
{
  // Its own workspace, so restore sees no account another test paired.
  const workspace = new PostgresGatewayStore(url, randomUUID());
  const accountId = randomUUID();
  await workspace.registerAccount(accountId, resolved);
  const { gateway, sockets, drain } = pairingGateway(20, workspace);
  try
  {
    await gateway.start(accountId);
    const first = sockets[0];
    assert.ok(first);
    first.events.emit("connection.update", { qr: "qr" });
    await new Promise(resolve => setTimeout(resolve, 50));
    await drain();
    assert.equal(first.authentication.creds.me?.id, `${resolved}@s.whatsapp.net`);
    assert.equal((await workspace.account(accountId)).state, "STOPPED");
    await gateway.stop(accountId);
    // Restore starts only paired accounts, so it leaves this one alone.
    await gateway.restore();
    assert.equal(sockets.length, 1);
    await gateway.start(accountId);
    const next = sockets[1];
    assert.ok(next);
    assert.equal(next.authentication.creds.me, undefined);
    assert.equal(next.authentication.creds.pairingCode, undefined);
  }
  finally
  {
    await gateway.close();
    await workspace.close();
  }
});

test("an account registered without an expected number pairs any number, as configured accounts did", async () =>
{
  const accountId = randomUUID();
  await store.createAccount(accountId);
  const { gateway, sockets, drain } = pairingGateway();
  try
  {
    await gateway.start(accountId);
    const first = sockets[0];
    assert.ok(first);
    first.events.emit("connection.update", { qr: "qr" });
    await drain();
    assert.deepEqual(first.pairingCodeRequests, []);
    assert.equal((await store.account(accountId)).pairingCode, null);
    first.pair();
    first.update("close", 515);
    await drain();
    sockets[1]?.update("open");
    await drain();
    assert.equal((await store.account(accountId)).state, "CONNECTED");
  }
  finally
  {
    await gateway.close();
  }
});
