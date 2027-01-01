import type { GatewayCommandResult, OutboundMessage } from "@digows/whatsapp-gateway-contracts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";
import { GatewayCommandWorker } from "../../src/application/command-ingress.ts";
import { Gateway } from "../../src/application/gateway.ts";
import type { AccountLease } from "../../src/domain/gateway-store.ts";
import { BaileysConnection } from "../../src/infrastructure/baileys/baileys-connection.ts";
import { SqlCommandInbox } from "../../src/infrastructure/sql/command-inbox.ts";
import type { SqlGatewayStore } from "../../src/infrastructure/sql/gateway-store.ts";
import { migrateGatewayStorage, openGatewayStorage } from "../../src/infrastructure/sql/storage.ts";
import { NativeSocketFixture } from "./native-socket.ts";

export const group = "120363000000000001@g.us";

/** A connected account on a fake socket, whose sends go through the command inbox as a consumer's do. */
export class ConnectedAccount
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
    const logger = pino({ level: "info" }, { write: line => logged.push(JSON.parse(line)) });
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
  /** With `ends` false, the command is left open, as when the gateway stops during the send. */
  async send(recipientAddress: string, idempotencyKey: string, ends = true): Promise<GatewayCommandResult>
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
    assert.equal(await new GatewayCommandWorker(this.inbox, this.gateway).runOne(this.lease), ends);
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
  async stop(): Promise<void>
  {
    await this.gateway.close();
  }
  async close(): Promise<void>
  {
    await this.gateway.close();
    await this.storage.close();
    await rm(this.directory, { recursive: true, force: true });
  }
}
