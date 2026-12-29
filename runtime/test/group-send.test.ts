import type { GatewayCommandResult, OutboundMessage } from "@digows/whatsapp-gateway-contracts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import pino from "pino";
import { GatewayCommandWorker } from "../src/application/command-ingress.ts";
import { Gateway } from "../src/application/gateway.ts";
import type { AccountLease } from "../src/domain/gateway-store.ts";
import { BaileysConnection } from "../src/infrastructure/baileys/baileys-connection.ts";
import { SqlCommandInbox } from "../src/infrastructure/sql/command-inbox.ts";
import type { SqlGatewayStore } from "../src/infrastructure/sql/gateway-store.ts";
import { migrateGatewayStorage, openGatewayStorage } from "../src/infrastructure/sql/storage.ts";
import { NativeSocketFixture } from "./support/native-socket.ts";

const group = "120363000000000001@g.us";
const person = "200@s.whatsapp.net";

/** WhatsApp's refusal as Baileys raises it: the code goes in `data`. */
function refusal(text: string, code: number): Error
{
  return Object.assign(new Error(text), { data: code });
}

/** A connected account on a fake socket, whose sends go through the command inbox as a consumer's do. */
class ConnectedAccount
{
  private constructor(
    readonly logged: Record<string, unknown>[],
    private readonly directory: string,
    private readonly storage: Awaited<ReturnType<typeof openGatewayStorage>>,
    private readonly gateway: Gateway,
    private readonly inbox: SqlCommandInbox,
    private readonly lease: AccountLease,
    readonly store: SqlGatewayStore,
    readonly accountId: string,
    readonly socket: NativeSocketFixture,
  )
  {}
  static async open(): Promise<ConnectedAccount>
  {
    const temporaryRoot = process.env["TMPDIR"];
    if (!temporaryRoot) throw new Error("Explicit owned TMPDIR required");
    const directory = await mkdtemp(join(temporaryRoot, "gateway-group-send-"));
    const configuration = {
      engine: "sqlite",
      workspaceId: randomUUID(),
      filename: join(directory, "gateway.sqlite"),
      mode: "local",
    } as const;
    await migrateGatewayStorage(configuration);
    const storage = await openGatewayStorage(configuration);
    const store = storage.workspace(configuration.workspaceId);
    const { accountId } = await store.createAccount();
    const logged: Record<string, unknown>[] = [];
    const logger = pino({ level: "warn" }, { write: line => logged.push(JSON.parse(line)) });
    let socket: NativeSocketFixture | undefined;
    let connection: BaileysConnection | undefined;
    let lease: AccountLease | undefined;
    const gateway = new Gateway(
      store,
      (_account, owned) =>
      {
        lease = owned;
        connection = new BaileysConnection(
          store,
          owned,
          null,
          socketConfiguration =>
          {
            socket = new NativeSocketFixture(socketConfiguration);
            return socket.socket;
          },
          30000,
          50,
          logger,
        );
        return connection;
      },
      { minimumDelayMs: 0, maximumDelayMs: 0, typingDelayMs: 0, sendTimeoutMs: 1000 },
      undefined,
      logger,
    );
    await gateway.start(accountId);
    assert.ok(socket && connection && lease);
    socket.pair();
    socket.update("open");
    await connection.drainEvents();
    socket.groupSubjects.set(group, "Casa da Praia");
    return new ConnectedAccount(
      logged,
      directory,
      storage,
      gateway,
      new SqlCommandInbox(store),
      lease,
      store,
      accountId,
      socket,
    );
  }
  async send(recipientAddress: string, idempotencyKey: string): Promise<GatewayCommandResult>
  {
    const requestId = randomUUID();
    const message: OutboundMessage = {
      channel: "WHATSAPP",
      senderAddress: "100@s.whatsapp.net",
      recipientAddress,
      idempotencyKey,
      contentKind: "TEXT",
      text: "Olá",
    };
    await this.inbox.submit({
      apiVersion: "1",
      workspaceId: this.store.workspaceId,
      accountId: this.accountId,
      requestId,
      type: "send",
      message,
    });
    assert.equal(await new GatewayCommandWorker(this.inbox, this.gateway).runOne(this.lease), true);
    return this.inbox.result(this.accountId, requestId);
  }
  /** Nothing went out, the caller can tell, and the account still works. */
  async assertNotSent(result: GatewayCommandResult, idempotencyKey: string): Promise<void>
  {
    assert.equal(result.state, "FAILED");
    assert.equal(result.failure, "EXECUTION_FAILED");
    const operation = await this.store.operation(this.accountId, idempotencyKey);
    assert.equal(operation.state, "FAILED");
    assert.equal(operation.acceptedParts, 0);
    assert.deepEqual(this.socket.sent, []);
    assert.equal(this.socket.closed, false);
    assert.equal((await this.store.account(this.accountId)).state, "CONNECTED");
  }
  refusals(): unknown[]
  {
    return this.logged.filter(line => line["event"] === "group_send_refused").map(line => line["reason"]);
  }
  async close(): Promise<void>
  {
    await this.gateway.close();
    await this.storage.close();
    await rm(this.directory, { recursive: true, force: true });
  }
}

for (
  const [name, failure, reason] of [
    ["WhatsApp does not describe", refusal("rate-overlimit", 429), "GROUP_UNAVAILABLE"],
    ["the account is not in", refusal("forbidden", 403), "NOT_IN_GROUP"],
  ] as const
)
{
  test(`a send to a group that ${name} is not sent, and the account stays connected`, async () =>
  {
    const account = await ConnectedAccount.open();
    try
    {
      account.socket.groupFailure = failure;
      await account.assertNotSent(await account.send(group, "refused"), "refused");
      assert.deepEqual(account.refusals(), [reason]);
      assert.doesNotMatch(JSON.stringify(account.logged), /120363000000000001|100@s/u);

      // The refusal is final for its key, even once WhatsApp answers; a new message goes out.
      account.socket.groupFailure = undefined;
      const repeated = await account.send(group, "refused");
      assert.ok(repeated.response?.type === "send");
      assert.equal(repeated.response.result.state, "FAILED");
      assert.deepEqual(account.socket.sent, []);
      const next = await account.send(group, "next");
      assert.ok(next.response?.type === "send");
      assert.equal(next.response.result.state, "ACCEPTED");
      assert.equal(account.socket.sent.length, 1);
    }
    finally
    {
      await account.close();
    }
  });
}

test("a metadata query that never answers ends the send as not sent", async () =>
{
  const account = await ConnectedAccount.open();
  try
  {
    account.socket.socket.groupMetadata = async () => new Promise(() => undefined);
    await account.assertNotSent(await account.send(group, "silent"), "silent");
    assert.deepEqual(account.refusals(), ["GROUP_UNAVAILABLE"]);
  }
  finally
  {
    await account.close();
  }
});

test("a group send goes out once and asks for the group once, before it starts", async () =>
{
  const account = await ConnectedAccount.open();
  try
  {
    const states: string[] = [];
    const query = account.socket.socket.groupMetadata;
    account.socket.socket.groupMetadata = async chatAddress =>
    {
      states.push((await account.store.operation(account.accountId, "group")).state);
      return query(chatAddress);
    };
    const result = await account.send(group, "group");
    assert.ok(result.response?.type === "send");
    assert.equal(result.response.result.state, "ACCEPTED");
    assert.deepEqual(states, ["PENDING"]);
    assert.deepEqual(account.socket.sent.map(({ recipient }) => recipient), [group]);
    await account.send(group, "group");
    assert.equal(account.socket.sent.length, 1);
    // Each send reads the group again: who is in it may have changed.
    await account.send(group, "second");
    assert.deepEqual(account.socket.groupQueries, [group, group]);
  }
  finally
  {
    await account.close();
  }
});

test("a private send asks for no group", async () =>
{
  const account = await ConnectedAccount.open();
  try
  {
    account.socket.groupFailure = refusal("forbidden", 403);
    const result = await account.send(person, "private");
    assert.ok(result.response?.type === "send");
    assert.equal(result.response.result.state, "ACCEPTED");
    assert.deepEqual(account.socket.groupQueries, []);
    assert.deepEqual(account.socket.sent.map(({ recipient }) => recipient), [person]);
  }
  finally
  {
    await account.close();
  }
});
