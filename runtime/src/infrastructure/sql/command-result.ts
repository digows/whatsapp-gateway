import { type GatewayCommandResult, GatewayCommandResultSchema } from "@digows/whatsapp-gateway-contracts";
import type { Selectable } from "kysely";
import { appendGatewayEvent } from "./event-log.ts";
import type { GatewayTransaction, SqlGatewayStore } from "./gateway-store.ts";
import { type CommandTable, jsonValue } from "./tables.ts";

/** Publishes the command as it is now in the table. */
export async function appendCommandResult(
  store: SqlGatewayStore,
  transaction: GatewayTransaction,
  row: Selectable<CommandTable>,
): Promise<void>
{
  await appendGatewayEvent(store, transaction, row.account_id, {
    type: "com.digows.whatsapp.command.updated.v1",
    data: commandResult(row),
  });
}
export function commandResult(row: Selectable<CommandTable>): GatewayCommandResult
{
  return GatewayCommandResultSchema.parse({
    apiVersion: "1",
    workspaceId: row.workspace_id,
    accountId: row.account_id,
    requestId: row.request_id,
    sequence: row.sequence,
    state: row.state,
    response: jsonValue(row.response),
    ...(row.retry_at === null
      ? { failure: row.failure }
      : { failure: "DAILY_LIMIT", retryAt: new Date(row.retry_at).toISOString() }),
  });
}
