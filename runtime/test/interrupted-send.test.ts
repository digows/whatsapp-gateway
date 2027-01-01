import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pino from "pino";
import { GatewayCommandIngress } from "../src/application/command-ingress.ts";
import { GatewayFleetParticipant } from "../src/application/fleet-participant.ts";
import { Gateway } from "../src/application/gateway.ts";
import { GatewayPrincipal } from "../src/domain/authorization.ts";
import type { PreparedWhatsAppSend } from "../src/domain/connection.ts";
import type { SendAttempt } from "../src/domain/send-attempt.ts";
import { SqlFleetStore } from "../src/infrastructure/sql/fleet-store.ts";
import {
  migrateGatewayStorage,
  openGatewayStorage,
  type StorageConfiguration,
} from "../src/infrastructure/sql/storage.ts";
import { ControlledConnection } from "./support/controlled-connection.ts";
import { testSchemaSetting } from "./support/database-schema.ts";

const temporaryRoot = process.env["TMPDIR"];
const postgresUrl = process.env["GATEWAY_TEST_DATABASE_URL"];
if (!temporaryRoot || !postgresUrl) throw new Error("Explicit isolated fixtures required");
const logger = pino({ level: "silent" });
const sendTimeoutMs = 3000;
type StopPoint = "waiting its turn" | "before the write" | "while its keys are saved" | "after the write";

/**
 * Holds a send at one point until the gateway stops the connection, which ends it as Baileys does. A written message
 * still has its keys to save, and is sent once they are.
 */
class HeldConnection extends ControlledConnection
{
  private stopped = (): void => undefined;
  private readonly stopping = new Promise<void>(resolve => this.stopped = resolve);
  constructor(private readonly point: StopPoint, private readonly reached: () => void)
  {
    super();
  }
  override async send(prepared: PreparedWhatsAppSend, attempt: SendAttempt): Promise<void>
  {
    if (this.point !== "before the write") await super.send(prepared, attempt);
    this.reached();
    if (!await Promise.race([this.stopping, this.savingKeys])) throw new Error("Connection Closed");
  }
  keysSaved = (): void => undefined;
  private readonly savingKeys = new Promise<true>(resolve => this.keysSaved = () => resolve(true));
  disconnected = false;
  override async stop(): Promise<void>
  {
    this.disconnected = true;
    this.stopped();
  }
}

/** One paired account with one message, whose first gateway stops with the send at the given point. */
async function interruptSend(engine: "sqlite" | "postgresql", point: StopPoint)
{
  const directory = await mkdtemp(join(temporaryRoot!, "gateway-interrupted-send-"));
  const workspaceId = randomUUID();
  const configuration: StorageConfiguration = engine === "sqlite"
    ? { engine, workspaceId, filename: join(directory, "gateway.sqlite"), mode: "local" }
    : { engine, url: postgresUrl!, mode: "cluster", ...testSchemaSetting };
  await migrateGatewayStorage(configuration);
  const storage = await openGatewayStorage(configuration);
  const store = storage.workspace(workspaceId);
  const { accountId } = await store.createAccount();
  const states: string[] = [];
  const setState = store.setState.bind(store);
  store.setState = async (lease, state, ...details) =>
  {
    states.push(state);
    await setState(lease, state, ...details);
  };
  const fleet = new SqlFleetStore(store);
  const principal = new GatewayPrincipal("fixture", [{ workspaceId, accountIds: "*" }]);
  const ingress = new GatewayCommandIngress(fleet.commands);
  const connections: ControlledConnection[] = [];
  const open = (connection: ControlledConnection, spacingMs = 0) =>
  {
    connections.push(connection);
    const gateway = new Gateway(
      store,
      () => connection,
      { minimumDelayMs: spacingMs, maximumDelayMs: spacingMs, typingDelayMs: 0, sendTimeoutMs },
      undefined,
      logger,
    );
    return { gateway, participant: new GatewayFleetParticipant(fleet, gateway, {}, logger) };
  };
  const desire = (expectedRevision: number, enabled: boolean) =>
    fleet.setDesired({ apiVersion: "1", workspaceId, accountId, expectedRevision, enabled });
  const command = (idempotencyKey: string) => ({
    apiVersion: "1" as const,
    workspaceId,
    accountId,
    requestId: randomUUID(),
    type: "send" as const,
    message: {
      channel: "WHATSAPP" as const,
      contentKind: "TEXT" as const,
      senderAddress: "100@s.whatsapp.net",
      recipientAddress: "200@s.whatsapp.net",
      idempotencyKey,
      text: idempotencyKey,
    },
  });
  const interrupted = command("interrupted");
  const result = async () =>
    ingress.result(principal, { workspaceId, accountId, requestId: interrupted.requestId });

  let reached = (): void => undefined;
  const holding = new Promise<void>(resolve => reached = resolve);
  const waits = point === "waiting its turn";
  const held = new HeldConnection(point, reached);
  const first = waits ? open(new ControlledConnection(), 60000) : open(held);
  await desire(0, true);
  await first.participant.tick();
  await store.writeAuthentication(await first.gateway.ownership(accountId), [{
    category: "credentials",
    keyId: "default",
    serializedValue: JSON.stringify({ me: { id: "100@s.whatsapp.net" }, account: {} }),
  }]);
  // The message before this one makes it wait the time between two sends.
  if (waits) await ingress.submit(principal, command("earlier"));
  await ingress.submit(principal, interrupted);
  await first.participant.tick();
  if (!waits) await holding;
  else
  {
    while (await store.operation(accountId, "interrupted").then(() => false, () => true)) await delay(10);
    await delay(50);
  }
  return {
    store,
    accountId,
    held,
    states,
    lease: await first.gateway.ownership(accountId),
    desire,
    result,
    stop: () => first.participant.close(),
    operation: () => store.operation(accountId, "interrupted"),
    next: async () =>
    {
      // The time between sends outlives the first owner; the test does not wait for it.
      await store.transaction(async transaction =>
      {
        await transaction.updateTable("pacing").set({ next_send_at: new Date().toISOString() })
          .where("workspace_id", "=", workspaceId).where("account_id", "=", accountId).execute();
      });
      const second = open(new ControlledConnection());
      await second.participant.tick();
      await second.participant.drainCommands();
      await second.participant.close();
    },
    sent: () =>
      connections.flatMap(connection => connection.sent).filter(({ content }) =>
        "text" in content && content.text === "interrupted"
      ).map(({ options }) => options?.messageId),
    close: async () =>
    {
      await first.participant.close();
      await storage.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

for (const engine of ["sqlite", "postgresql"] as const)
{
  for (const point of ["waiting its turn", "before the write"] as const)
  {
    test(`${engine}: a send stopped ${point} goes out once, through the next owner`, async () =>
    {
      const send = await interruptSend(engine, point);
      try
      {
        await send.stop();
        assert.equal((await send.result()).state, "EXECUTING");
        const waiting = await send.operation();
        assert.deepEqual([waiting.state, waiting.acceptedParts], ["PENDING", 0]);
        assert.deepEqual(send.sent(), []);
        await send.next();
        assert.equal((await send.result()).state, "COMPLETED");
        assert.equal((await send.operation()).state, "ACCEPTED");
        // The same WhatsApp identifier that the first owner reserved.
        assert.deepEqual(send.sent(), waiting.nativeIds);
      }
      finally
      {
        await send.close();
      }
    });
  }
  test(`${engine}: a send stopped while its keys are saved ends ACCEPTED, and what arrives meanwhile is kept`, async () =>
  {
    const send = await interruptSend(engine, "while its keys are saved");
    try
    {
      const stopping = send.stop();
      // Long enough for the account to be closing, and the keys are still not saved.
      await delay(500);
      await send.held.events.received({
        channel: "WHATSAPP",
        contentKind: "TEXT",
        channelMessageId: randomUUID(),
        mentionsReceiver: false,
        senderAddress: "200@s.whatsapp.net",
        receivingAddress: "100@s.whatsapp.net",
        chatAddress: "200@s.whatsapp.net",
        occurredAt: new Date().toISOString(),
        text: "arrives meanwhile",
      }, "{}");
      assert.equal(send.held.disconnected, false);
      send.held.keysSaved();
      await stopping;
      assert.equal((await send.operation()).state, "ACCEPTED");
      assert.equal((await send.store.account(send.accountId)).state, "STOPPED");
      assert.deepEqual(send.states, ["CONNECTED", "STOPPED"]);
      await send.next();
      assert.equal((await send.result()).state, "COMPLETED");
      assert.equal(send.sent().length, 1);
    }
    finally
    {
      await send.close();
    }
  });
  test(`${engine}: a gateway that loses the account during the stop disconnects at once`, async () =>
  {
    const send = await interruptSend(engine, "after the write");
    try
    {
      const startedAt = Date.now();
      const stopping = send.stop();
      send.lease.lose();
      assert.equal(send.held.disconnected, true);
      await stopping;
      assert.ok(Date.now() - startedAt < sendTimeoutMs);
    }
    finally
    {
      await send.close();
    }
  });
  test(`${engine}: a written send that never ends is cut at its timeout, stays UNKNOWN and is not repeated`, async () =>
  {
    const send = await interruptSend(engine, "after the write");
    try
    {
      const startedAt = Date.now();
      await send.stop();
      assert.ok(Date.now() - startedAt < sendTimeoutMs + 3000);
      assert.equal((await send.store.account(send.accountId)).state, "STOPPED");
      await send.next();
      const result = await send.result();
      assert.ok(result.response?.type === "send");
      assert.equal(result.response.result.state, "UNKNOWN");
      assert.equal(send.sent().length, 1);
    }
    finally
    {
      await send.close();
    }
  });
  test(`${engine}: a send interrupted by turning the account off does not go out when it is on again`, async () =>
  {
    const send = await interruptSend(engine, "waiting its turn");
    try
    {
      await send.desire(1, false);
      await send.stop();
      await send.desire(2, true);
      await send.next();
      const result = await send.result();
      assert.ok(result.response?.type === "send");
      assert.equal(result.response.result.state, "FAILED");
      assert.deepEqual(send.sent(), []);
    }
    finally
    {
      await send.close();
    }
  });
}
