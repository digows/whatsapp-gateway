import {
  type GatewayCommand,
  type GatewayCommandResponse,
  GatewayCommandResponseSchema,
  GatewayCommandSchema,
  type OperationResult,
  outboundMessageDigest,
} from "@digows/whatsapp-gateway-contracts";
import type { Selectable } from "kysely";
import { randomUUID } from "node:crypto";
import { outboundPartCount } from "../../domain/outbound-parts.ts";
import { appendCommandResult } from "./command-result.ts";
import { appendGatewayEvent } from "./event-log.ts";
import { type GatewayTransaction, operationResult, type SqlGatewayStore } from "./gateway-store.ts";
import { type CommandTable, jsonValue } from "./tables.ts";

/** Whether the account was turned off. One that no desired state was ever recorded for is not. */
export async function isTurnedOff(
  store: SqlGatewayStore,
  transaction: GatewayTransaction,
  accountId: string,
): Promise<boolean>
{
  const desired = await transaction.selectFrom("desired_account").select("enabled")
    .where("workspace_id", "=", store.workspaceId).where("account_id", "=", accountId).executeTakeFirst();
  return desired?.enabled === 0;
}
/** Ends the commands that wait for an account being turned off, so none goes out when it is turned on again. */
export async function refuseWaitingCommands(
  store: SqlGatewayStore,
  transaction: GatewayTransaction,
  accountId: string,
): Promise<void>
{
  const waiting = await transaction.selectFrom("command").selectAll().where(
    "workspace_id",
    "=",
    store.workspaceId,
  )
    .where("account_id", "=", accountId).where("state", "=", "PENDING").orderBy("sequence").execute();
  for (const row of waiting) await refuseCommand(store, transaction, row);
}
/**
 * Ends the commands that an earlier owner left running before the account was turned off. The caller owns the account,
 * so none of them is still running.
 */
export async function refuseInterruptedCommands(
  store: SqlGatewayStore,
  transaction: GatewayTransaction,
  accountId: string,
): Promise<void>
{
  const interrupted = await transaction.selectFrom("command").selectAll()
    .where("workspace_id", "=", store.workspaceId).where("account_id", "=", accountId)
    .where("state", "=", "EXECUTING").orderBy("sequence").execute();
  for (const row of interrupted) await refuseCommand(store, transaction, row);
}
/** Ends one command of an account that is off: a send as not sent, or UNKNOWN when a part of it may have gone out. */
export async function refuseCommand(
  store: SqlGatewayStore,
  transaction: GatewayTransaction,
  row: Selectable<CommandTable>,
): Promise<Selectable<CommandTable>>
{
  const command = GatewayCommandSchema.parse(jsonValue(row.command));
  const response = command.type === "send" ? await refusedSend(store, transaction, command) : null;
  const refused = await transaction.updateTable("command").set({
    state: response ? "COMPLETED" : "FAILED",
    response: response ? JSON.stringify(response) : null,
    failure: response ? null : "EXECUTION_FAILED",
    claim_token: null,
    generation: null,
  }).where("workspace_id", "=", store.workspaceId).where("account_id", "=", row.account_id)
    .where("request_id", "=", row.request_id).returningAll().executeTakeFirstOrThrow();
  await appendCommandResult(store, transaction, refused);
  return refused;
}
async function refusedSend(
  store: SqlGatewayStore,
  transaction: GatewayTransaction,
  command: Extract<GatewayCommand, { type: "send" }>,
): Promise<GatewayCommandResponse | null>
{
  const { message, accountId, requestId } = command;
  const { workspaceId } = store;
  const digest = await outboundMessageDigest(message);
  const respond = (result: OperationResult): GatewayCommandResponse =>
    GatewayCommandResponseSchema.parse({
      apiVersion: "1",
      workspaceId,
      accountId,
      requestId,
      type: "send",
      result,
    });
  const operation = await transaction.selectFrom("operation").selectAll().where(
    "workspace_id",
    "=",
    workspaceId,
  )
    .where("account_id", "=", accountId).where("key", "=", message.idempotencyKey).executeTakeFirst();
  if (!operation)
  {
    const nativeIds = Array.from(
      { length: outboundPartCount(message) },
      () => randomUUID().replaceAll("-", "").toUpperCase(),
    );
    const refused = await transaction.insertInto("operation").values({
      workspace_id: workspaceId,
      account_id: accountId,
      key: message.idempotencyKey,
      digest,
      native_ids: JSON.stringify(nativeIds),
      state: "FAILED",
    }).returningAll().executeTakeFirstOrThrow();
    const result = operationResult(refused);
    await appendGatewayEvent(store, transaction, accountId, {
      type: "com.digows.whatsapp.operation.updated.v1",
      data: result,
    });
    return respond(result);
  }
  // Like a send of an account that is on, a key reused for other content fails and leaves its operation as it is.
  if (operation.digest !== digest) return null;
  if (["ACCEPTED", "UNKNOWN", "FAILED"].includes(operation.state)) return respond(operationResult(operation));
  if (await isRunningElsewhere(store, transaction, command))
  {
    // Its own command ends that operation; this one only cannot tell how.
    return respond({ ...operationResult(operation), state: "UNKNOWN" });
  }
  const ended = await transaction.updateTable("operation").set({
    state: operation.state === "PENDING" && operation.accepted_parts === 0 ? "FAILED" : "UNKNOWN",
  }).where("workspace_id", "=", workspaceId).where("account_id", "=", accountId)
    .where("key", "=", message.idempotencyKey).returningAll().executeTakeFirstOrThrow();
  const result = operationResult(ended);
  await appendGatewayEvent(store, transaction, accountId, {
    type: "com.digows.whatsapp.operation.updated.v1",
    data: result,
  });
  return respond(result);
}
/** Whether another command, still running, sends the same operation. */
async function isRunningElsewhere(
  store: SqlGatewayStore,
  transaction: GatewayTransaction,
  command: Extract<GatewayCommand, { type: "send" }>,
): Promise<boolean>
{
  const running = await transaction.selectFrom("command").select("command")
    .where("workspace_id", "=", store.workspaceId).where("account_id", "=", command.accountId)
    .where("state", "=", "EXECUTING").where("request_id", "!=", command.requestId).execute();
  return running.some(row =>
  {
    const other = GatewayCommandSchema.parse(jsonValue(row.command));
    return other.type === "send" && other.message.idempotencyKey === command.message.idempotencyKey;
  });
}
