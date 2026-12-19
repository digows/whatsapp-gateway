import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Gateway } from "../src/application/gateway.ts";
import { GatewayQueryService } from "../src/application/query-service.ts";
import { GatewayPrincipal } from "../src/domain/authorization.ts";
import { BaileysConnection } from "../src/infrastructure/baileys/baileys-connection.ts";
import { SqlGatewayHistory } from "../src/infrastructure/sql/history.ts";
import { migrateGatewayStorage, openGatewayStorage } from "../src/infrastructure/sql/storage.ts";
import { NativeSocketFixture } from "./support/native-socket.ts";

test("group queries return the name and the list of groups WhatsApp currently gives the account, and fail without one", async () =>
{
  const temporaryRoot = process.env["TMPDIR"];
  if (!temporaryRoot) throw new Error("Explicit owned TMPDIR required");
  const directory = await mkdtemp(join(temporaryRoot, "gateway-group-"));
  const configuration = {
    engine: "sqlite",
    workspaceId: randomUUID(),
    filename: join(directory, "gateway.sqlite"),
    mode: "local",
  } as const;
  await migrateGatewayStorage(configuration);
  const storage = await openGatewayStorage(configuration);
  const store = storage.workspace(configuration.workspaceId);
  const account = await store.createAccount();
  let socket: NativeSocketFixture | undefined;
  let connection: BaileysConnection | undefined;
  const gateway = new Gateway(store, (_account, lease) =>
  {
    connection = new BaileysConnection(
      store,
      lease,
      null,
      socketConfiguration =>
      {
        socket = new NativeSocketFixture(socketConfiguration);
        return socket.socket;
      },
      30000,
      50,
    );
    return connection;
  }, { minimumDelayMs: 0, maximumDelayMs: 0, typingDelayMs: 0 });
  const queries = new GatewayQueryService(store, gateway, new SqlGatewayHistory(store));
  const principal = new GatewayPrincipal("group-reader", [{
    workspaceId: store.workspaceId,
    accountIds: [account.accountId],
  }]);
  const group = "120363000000000001@g.us";
  const request = {
    apiVersion: "1",
    workspaceId: store.workspaceId,
    accountId: account.accountId,
    requestId: randomUUID(),
    type: "group.get",
    chatAddress: group,
  } as const;
  try
  {
    await gateway.start(account.accountId);
    assert.ok(socket);
    assert.ok(connection);
    await assert.rejects(gateway.groupName(account.accountId, group), /socket unavailable/u);
    socket.pair();
    socket.update("open");
    await connection.drainEvents();
    socket.groupSubjects.set(group, "Casa da Praia");
    const { chatAddress: _chatAddress, ...identity } = request;
    assert.deepEqual(await queries.execute(principal, request), {
      ...identity,
      result: { name: "Casa da Praia" },
    });
    assert.deepEqual(socket.groupQueries, [group]);
    await assert.rejects(
      gateway.groupName(account.accountId, "120363000000000002@g.us"),
      /item-not-found/u,
    );
    await assert.rejects(
      gateway.groupName(account.accountId, "200@s.whatsapp.net"),
      /group address invalid/u,
    );
    socket.groupSubjects.set(group, "");
    await assert.rejects(queries.execute(principal, request));
    assert.equal(socket.groupQueries.length, 3);
    await assert.rejects(
      queries.execute(
        new GatewayPrincipal("foreign", [{ workspaceId: store.workspaceId, accountIds: [randomUUID()] }]),
        request,
      ),
    );
    assert.equal(socket.groupQueries.length, 3);

    // The list asks WhatsApp for every group the account takes part in, ordered by address.
    socket.groupSubjects.set(group, "Casa da Praia");
    socket.groupSubjects.set("120363000000000000@g.us", "Condomínio");
    const { chatAddress: _listedAddress, ...listing } = {
      ...request,
      requestId: randomUUID(),
      type: "group.list",
    };
    assert.deepEqual(await queries.execute(principal, listing), {
      ...listing,
      result: {
        groups: [
          { chatAddress: "120363000000000000@g.us", name: "Condomínio" },
          { chatAddress: group, name: "Casa da Praia" },
        ],
      },
    });
  }
  finally
  {
    await gateway.close();
    await storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});
