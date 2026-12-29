import {
  type Account,
  AccountScopeSchema,
  canonicalGatewayJson,
  type DeliveryObservation,
  ExpectedAddressSchema,
  GatewayIdentifierSchema,
  type GroupMembershipChange,
  GroupMembershipChangeSchema,
  type InboundMessage,
  type MediaReference,
  MediaReferenceSchema,
  type OperationResult,
  OperationStateSchema,
  type OutboundMessage,
  outboundMessageDigest,
  type SessionState,
  wrongNumberPrefix,
} from "@digows/whatsapp-gateway-contracts";
import { type Selectable, sql, type Transaction } from "kysely";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AcceptedOutboundPart } from "../../domain/accepted-outbound-part.ts";
import {
  GatewayConflictError,
  GatewayEventsPendingError,
  GatewayResourceUnavailableError,
} from "../../domain/errors.ts";
import {
  type AccountLease,
  type AuthenticationMutation,
  type GatewayStore,
} from "../../domain/gateway-store.ts";
import { AccountPacing, type PacingPolicy } from "../../domain/pacing.ts";
import { SendOperation } from "../../domain/send-operation.ts";
import { appendGatewayEvent } from "./event-log.ts";
import { retainAcceptedOutbound, retainSnapshot } from "./history.ts";
import type { GatewayStorage } from "./storage.ts";
import { type AccountTable, type GatewayTables, jsonValue, type OperationTable } from "./tables.ts";
export type GatewayTransaction = Transaction<GatewayTables>;
/** Every table with rows of an account, those that refer to others first; the account itself is erased last. */
const accountTables = [
  "webhook_delivery",
  "webhook_destination",
  "public_event",
  "authentication",
  "operation",
  "event",
  "media",
  "pacing",
  "delivery",
  "command",
  "desired_account",
  "stream_receipt",
  "stream_cursor",
  "message_snapshot",
] as const;
interface DatabaseClock
{
  now: Date | string;
}
interface ElectionResult
{
  elected: boolean;
}
export class SqlGatewayStore implements GatewayStore
{
  readonly workspaceId: string;
  constructor(protected readonly storage: GatewayStorage, workspaceId: string)
  {
    this.workspaceId = storage.validateWorkspace(workspaceId);
  }
  /**
   * Erases everything the database holds of an account that is off, under its exclusive ownership. It publishes nothing:
   * the account's own events are erased with it, once these streams have all of them.
   */
  async eraseAccount(lease: AccountLease, streams: readonly string[]): Promise<void>
  {
    await this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      const desired = await transaction.selectFrom("desired_account").select("enabled")
        .where("workspace_id", "=", this.workspaceId).where("account_id", "=", lease.accountId)
        .executeTakeFirst();
      if (desired?.enabled === 1) throw new GatewayConflictError("Account is enabled");
      await this.assertPublished(transaction, lease.accountId, streams);
      for (const table of accountTables)
      {
        await transaction.deleteFrom(table).where("workspace_id", "=", this.workspaceId)
          .where("account_id", "=", lease.accountId).execute();
      }
      await transaction.deleteFrom("account").where("workspace_id", "=", this.workspaceId)
        .where("id", "=", lease.accountId).execute();
    });
  }
  async assertEventsPublished(accountId: string, streams: readonly string[]): Promise<void>
  {
    await this.transaction(async transaction => this.assertPublished(transaction, accountId, streams));
  }
  /** Only these streams count: the position of a stream that is no longer published, as after a new prefix, stays. */
  private async assertPublished(
    transaction: GatewayTransaction,
    accountId: string,
    streams: readonly string[],
  ): Promise<void>
  {
    if (!streams.length) return;
    const pending = await transaction.selectFrom("stream_cursor").innerJoin(
      "public_event",
      join =>
        join.onRef("public_event.workspace_id", "=", "stream_cursor.workspace_id")
          .onRef("public_event.account_id", "=", "stream_cursor.account_id")
          .onRef("public_event.sequence", ">", "stream_cursor.position"),
    ).select("public_event.id").where("stream_cursor.workspace_id", "=", this.workspaceId)
      .where("stream_cursor.account_id", "=", accountId).where("stream_cursor.stream_name", "in", streams)
      .limit(1).executeTakeFirst();
    if (pending) throw new GatewayEventsPendingError();
  }
  discardErasedLog(): void
  {
    this.storage.discardErasedLog();
  }
  async transaction<Result>(work: (transaction: GatewayTransaction) => Promise<Result>): Promise<Result>
  {
    return this.storage.database.transaction().execute(async transaction =>
    {
      if (this.storage.engine === "postgresql")
      {
        await sql`SELECT set_config('gateway.workspace_id',${this.workspaceId},true)`.execute(transaction);
      }
      return work(transaction);
    });
  }
  async databaseTime(transaction: GatewayTransaction): Promise<Date>
  {
    const clock = this.storage.engine === "postgresql"
      ? await sql<DatabaseClock>`SELECT clock_timestamp() AS now`.execute(transaction)
      : await sql<DatabaseClock>`SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS now`.execute(transaction);
    const value = clock.rows[0]?.now;
    if (!value) throw new Error("Database clock unavailable");
    return new Date(value);
  }
  async tryCoordinate(transaction: GatewayTransaction): Promise<boolean>
  {
    if (this.storage.engine === "sqlite") return true;
    const result = await sql<ElectionResult>`SELECT pg_try_advisory_xact_lock(hashtextextended(${
      "gateway:coordinator:" + this.workspaceId
    },0)) AS elected`.execute(transaction);
    return result.rows[0]?.elected === true;
  }
  async createAccount(requestedAccountId: string = randomUUID()): Promise<Account>
  {
    return this.insertAccount(requestedAccountId, null);
  }
  async registerAccount(requestedAccountId: string, requestedExpectedAddress: string): Promise<Account>
  {
    return this.insertAccount(requestedAccountId, ExpectedAddressSchema.parse(requestedExpectedAddress));
  }
  private async insertAccount(requestedAccountId: string, expectedAddress: string | null): Promise<Account>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    AccountScopeSchema.parse({ workspaceId: this.workspaceId, accountId });
    await this.transaction(async transaction =>
    {
      const created = await transaction.insertInto("account").values({
        workspace_id: this.workspaceId,
        id: accountId,
        native_jid: null,
        qr: null,
        expected_address: expectedAddress,
        pairing_code: null,
      }).onConflict(conflict => conflict.doNothing()).returningAll().executeTakeFirst();
      if (!created && expectedAddress !== null)
      {
        const existing = await transaction.selectFrom("account").select("expected_address").where(
          "workspace_id",
          "=",
          this.workspaceId,
        ).where("id", "=", accountId).executeTakeFirstOrThrow();
        if (existing.expected_address !== expectedAddress)
        {
          throw new GatewayConflictError("Account is registered for another number");
        }
      }
      if (created)
      {
        await appendGatewayEvent(this, transaction, accountId, {
          type: "com.digows.whatsapp.account.updated.v1",
          data: this.scopedAccount(created),
        });
      }
      const now = new Date().toISOString();
      await transaction.insertInto("pacing").values({
        workspace_id: this.workspaceId,
        account_id: accountId,
        next_send_at: now,
        started_at: now,
        last_active_at: now,
        recent_times: "[]",
        daily_date: now.slice(0, 10),
        daily_count: 0,
      }).onConflict(conflict => conflict.doNothing()).execute();
    });
    return this.account(accountId);
  }
  private scopedAccount(row: Selectable<AccountTable>): Account
  {
    return {
      workspaceId: this.workspaceId,
      accountId: row.id,
      state: row.state,
      generation: row.generation,
      nativeJid: row.native_jid,
      qr: row.qr,
      expectedAddress: row.expected_address,
      pairingCode: row.pairing_code,
    };
  }
  async account(requestedAccountId: string): Promise<Account>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.transaction(async transaction =>
    {
      const row = await transaction.selectFrom("account").selectAll().where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("id", "=", accountId).executeTakeFirst();
      if (!row) throw new GatewayResourceUnavailableError("Account unavailable");
      return this.scopedAccount(row);
    });
  }
  async accounts(): Promise<readonly Account[]>
  {
    return this.transaction(async transaction =>
      (await transaction.selectFrom("account").selectAll().where("workspace_id", "=", this.workspaceId)
        .orderBy("id").execute()).map(row => this.scopedAccount(row))
    );
  }
  async acquire(requestedAccountId: string): Promise<AccountLease>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    await this.account(accountId);
    return this.storage.acquire(this, accountId);
  }
  /** Takes the ownership to remove the account, which publishes nothing. */
  async acquireForRemoval(requestedAccountId: string): Promise<AccountLease>
  {
    return this.storage.acquire(this, GatewayIdentifierSchema.parse(requestedAccountId), false);
  }
  async advanceGeneration(requestedAccountId: string, published = true): Promise<number>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.transaction(async transaction =>
    {
      const row = await transaction.updateTable("account").set({ generation: sql`generation+1` }).where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("id", "=", accountId).returningAll().executeTakeFirst();
      if (!row) throw new GatewayResourceUnavailableError("Account unavailable");
      if (!published) return row.generation;
      await appendGatewayEvent(this, transaction, accountId, {
        type: "com.digows.whatsapp.account.updated.v1",
        data: this.scopedAccount(row),
      });
      const interrupted = await transaction.updateTable("operation").set({ state: "UNKNOWN" }).where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("account_id", "=", accountId).where("state", "=", "IN_FLIGHT").returningAll().execute();
      for (const operation of interrupted)
      {
        await appendGatewayEvent(this, transaction, accountId, {
          type: "com.digows.whatsapp.operation.updated.v1",
          data: operationResult(operation),
        });
      }
      return row.generation;
    });
  }
  async assertOwnership(transaction: GatewayTransaction, lease: AccountLease): Promise<void>
  {
    if (lease.workspaceId !== this.workspaceId || !this.storage.owns(lease))
    {
      throw new Error("Account ownership lost");
    }
    const query = transaction.selectFrom("account").select("id").where("workspace_id", "=", this.workspaceId)
      .where("id", "=", lease.accountId).where("generation", "=", lease.generation);
    const row = await (this.storage.engine === "postgresql" ? query.forUpdate() : query).executeTakeFirst();
    if (!row) throw new Error("Account ownership changed");
  }
  async setState(
    lease: AccountLease,
    state: SessionState,
    nativeJid?: string,
    qr?: string,
    pairingCode?: string,
  ): Promise<void>
  {
    await this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      const previous = await transaction.selectFrom("account").selectAll().where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("id", "=", lease.accountId).executeTakeFirstOrThrow();
      const updated = await transaction.updateTable("account").set({
        state,
        // Another phone's digits last only until the next attempt starts.
        native_jid: nativeJid
          ?? (state === "CONNECTING" && previous.native_jid?.startsWith(wrongNumberPrefix)
            ? null
            : sql`native_jid`),
        qr: qr ?? null,
        pairing_code: pairingCode ?? null,
      }).where("workspace_id", "=", this.workspaceId).where("id", "=", lease.accountId).returningAll()
        .executeTakeFirstOrThrow();
      if (
        previous.state !== updated.state || previous.native_jid !== updated.native_jid
        || previous.qr !== updated.qr || previous.pairing_code !== updated.pairing_code
      )
      {
        await appendGatewayEvent(this, transaction, lease.accountId, {
          type: "com.digows.whatsapp.account.updated.v1",
          data: this.scopedAccount(updated),
        });
      }
    });
  }
  async reserve(
    lease: AccountLease,
    message: OutboundMessage,
    count: number,
    policy?: PacingPolicy,
  ): Promise<SendOperation>
  {
    const digest = await outboundMessageDigest(message);
    return this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      const ids = Array.from({ length: count }, () => randomUUID().replaceAll("-", "").toUpperCase());
      const inserted = await transaction.insertInto("operation").values({
        workspace_id: this.workspaceId,
        account_id: lease.accountId,
        key: message.idempotencyKey,
        digest,
        native_ids: JSON.stringify(ids),
      }).onConflict(conflict => conflict.doNothing()).returning("key").executeTakeFirst();
      const row = await transaction.selectFrom("operation").selectAll().where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("account_id", "=", lease.accountId).where("key", "=", message.idempotencyKey)
        .executeTakeFirst();
      if (!row) throw new GatewayResourceUnavailableError("Operation unavailable");
      if (row.digest !== digest) throw new Error("Operation key has a different payload");
      // A refusal undoes the reservation with the transaction, so the same key can be sent another day.
      if (policy && row.state === "PENDING" && row.accepted_parts === 0)
      {
        (await this.pacing(transaction, lease, policy)).assertFits(Date.now(), count);
      }
      const interrupted = row.state === "IN_FLIGHT";
      if (interrupted)
      {
        await transaction.updateTable("operation").set({ state: "UNKNOWN" }).where(
          "workspace_id",
          "=",
          this.workspaceId,
        ).where("account_id", "=", lease.accountId).where("key", "=", message.idempotencyKey).execute();
        row.state = "UNKNOWN";
      }
      if (inserted || interrupted)
      {
        await appendGatewayEvent(this, transaction, lease.accountId, {
          type: "com.digows.whatsapp.operation.updated.v1",
          data: operationResult(row),
        });
      }
      return SendOperation.restore(operationResult(row));
    });
  }
  async save(
    lease: AccountLease,
    operation: SendOperation,
    acceptedPart?: AcceptedOutboundPart,
  ): Promise<void>
  {
    if (operation.workspaceId !== this.workspaceId || operation.accountId !== lease.accountId)
    {
      throw new Error("Send operation scope mismatch");
    }
    await this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      const previous = await transaction.selectFrom("operation").select(["state", "accepted_parts"]).where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("account_id", "=", lease.accountId).where("key", "=", operation.key).executeTakeFirst();
      const updated = await transaction.updateTable("operation").set({
        state: operation.state,
        accepted_parts: operation.acceptedParts,
      }).where("workspace_id", "=", this.workspaceId).where("account_id", "=", lease.accountId).where(
        "key",
        "=",
        operation.key,
      ).where(expression =>
        expression.or([
          expression("state", "not in", ["ACCEPTED", "UNKNOWN", "FAILED"]),
          expression.and([
            expression("state", "=", operation.state),
            expression("accepted_parts", "=", operation.acceptedParts),
          ]),
        ])
      ).executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) throw new Error("Operation terminal state cannot be overwritten");
      if (previous?.state !== operation.state || previous?.accepted_parts !== operation.acceptedParts)
      {
        if (acceptedPart) await retainAcceptedOutbound(this, transaction, operation, acceptedPart);
        await appendGatewayEvent(this, transaction, lease.accountId, {
          type: "com.digows.whatsapp.operation.updated.v1",
          data: operation.snapshot(),
        });
      }
    });
  }
  async operation(requestedAccountId: string, key: string): Promise<OperationResult>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.transaction(async transaction =>
    {
      const row = await transaction.selectFrom("operation").selectAll().where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("account_id", "=", accountId).where("key", "=", key).executeTakeFirst();
      if (!row) throw new GatewayResourceUnavailableError("Operation unavailable");
      return operationResult(row);
    });
  }
  async readAuthentication(
    requestedAccountId: string,
    category: string,
    keyId: string,
  ): Promise<string | null>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.transaction(async transaction =>
      (await transaction.selectFrom("authentication").select("serialized_value").where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("account_id", "=", accountId).where("category", "=", category).where("key_id", "=", keyId)
        .executeTakeFirst())?.serialized_value ?? null
    );
  }
  async writeAuthentication(lease: AccountLease, mutations: readonly AuthenticationMutation[]): Promise<void>
  {
    await this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      for (const mutation of mutations)
      {
        if (mutation.serializedValue === null)
        {
          await transaction.deleteFrom("authentication").where("workspace_id", "=", this.workspaceId).where(
            "account_id",
            "=",
            lease.accountId,
          ).where("category", "=", mutation.category).where("key_id", "=", mutation.keyId).execute();
        }
        else
        {
          await transaction.insertInto("authentication").values({
            workspace_id: this.workspaceId,
            account_id: lease.accountId,
            category: mutation.category,
            key_id: mutation.keyId,
            serialized_value: mutation.serializedValue,
          }).onConflict(conflict =>
            conflict.columns(["workspace_id", "account_id", "category", "key_id"]).doUpdateSet({
              serialized_value: mutation.serializedValue!,
            })
          ).execute();
        }
      }
    });
  }
  async clearAuthentication(lease: AccountLease): Promise<void>
  {
    await this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      await transaction.deleteFrom("authentication").where("workspace_id", "=", this.workspaceId).where(
        "account_id",
        "=",
        lease.accountId,
      ).execute();
    });
  }
  async recordReceipt(lease: AccountLease, observation: DeliveryObservation): Promise<void>
  {
    await this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      const inserted = await transaction.insertInto("delivery").values({
        workspace_id: this.workspaceId,
        account_id: lease.accountId,
        message_id: observation.channelMessageId,
        status: observation.status,
        chat_address: observation.chatAddress,
        observed_at: new Date().toISOString(),
      }).onConflict(conflict => conflict.doNothing()).returning("message_id").executeTakeFirst();
      if (inserted)
      {
        await appendGatewayEvent(this, transaction, lease.accountId, {
          type: "com.digows.whatsapp.message.delivery.v1",
          data: { workspaceId: this.workspaceId, accountId: lease.accountId, ...observation },
        });
      }
    });
  }
  async recordGroupMembership(lease: AccountLease, observation: GroupMembershipChange): Promise<void>
  {
    const change = GroupMembershipChangeSchema.parse(observation);
    await this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      const digest = createHash("sha256").update(canonicalGatewayJson([
        "com.digows.whatsapp.group.membership.v1",
        this.workspaceId,
        lease.accountId,
        change.receivingAddress,
        change.chatAddress,
        change.channelMessageId,
        change.change,
      ])).digest().subarray(0, 16);
      // UUIDv8 retains one identity for this scoped native occurrence, including after log expiry.
      digest[6] = (digest[6]! & 0x0f) | 0x80;
      digest[8] = (digest[8]! & 0x3f) | 0x80;
      const hex = digest.toString("hex");
      const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${
        hex.slice(20)
      }`;
      await appendGatewayEvent(this, transaction, lease.accountId, {
        type: "com.digows.whatsapp.group.membership.v1",
        data: { workspaceId: this.workspaceId, accountId: lease.accountId, ...change },
      }, id);
    });
  }
  async receipts(requestedAccountId: string, messageId: string): Promise<readonly DeliveryObservation[]>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.transaction(async transaction =>
      (await transaction.selectFrom("delivery").selectAll().where("workspace_id", "=", this.workspaceId)
        .where("account_id", "=", accountId).where("message_id", "=", messageId).orderBy("observed_at")
        .execute()).map(row => ({
          channelMessageId: row.message_id,
          status: row.status,
          chatAddress: row.chat_address,
        }))
    );
  }
  async retain(lease: AccountLease, message: InboundMessage, native: string): Promise<void>
  {
    await this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      const id = createHash("sha256").update(canonicalGatewayJson(message)).digest("hex");
      const inserted = await transaction.insertInto("event").values({
        workspace_id: this.workspaceId,
        account_id: lease.accountId,
        id,
        message: JSON.stringify(message),
        native,
        error_name: null,
        created_at: new Date().toISOString(),
      }).onConflict(conflict => conflict.doNothing()).returning("id").executeTakeFirst();
      if (inserted)
      {
        await retainSnapshot(this, transaction, {
          workspaceId: this.workspaceId,
          accountId: lease.accountId,
          direction: "INBOUND",
          message,
          observedAt: (await this.databaseTime(transaction)).toISOString(),
          timestampSource: "PROVIDER",
          edited: false,
          deleted: false,
        }, native);
        await appendGatewayEvent(this, transaction, lease.accountId, {
          type: "com.digows.whatsapp.message.received.v1",
          data: { workspaceId: this.workspaceId, accountId: lease.accountId, message },
        });
      }
    });
  }
  async retainFailure(lease: AccountLease, native: string, errorName: string): Promise<void>
  {
    await this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      const id = "normalization-failed:" + createHash("sha256").update(native).digest("hex");
      const inserted = await transaction.insertInto("event").values({
        workspace_id: this.workspaceId,
        account_id: lease.accountId,
        id,
        kind: "NORMALIZATION_FAILED",
        message: null,
        native,
        error_name: errorName,
        created_at: new Date().toISOString(),
      }).onConflict(conflict => conflict.doNothing()).returning("id").executeTakeFirst();
      if (inserted)
      {
        await appendGatewayEvent(this, transaction, lease.accountId, {
          type: "com.digows.whatsapp.message.rejected.v1",
          data: { workspaceId: this.workspaceId, accountId: lease.accountId, errorName },
        });
      }
    });
  }
  async native(requestedAccountId: string, messageId: string, nativeChatId?: string): Promise<string>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.transaction(async transaction =>
    {
      let query = transaction.selectFrom("message_snapshot").select("native")
        .where("workspace_id", "=", this.workspaceId).where("account_id", "=", accountId)
        .where("message_id", "=", messageId).where("native", "is not", null);
      if (nativeChatId !== undefined)
      {
        const predicate = this.storage.engine === "postgresql"
          ? sql<
            boolean
          >`(case when native is json then native::jsonb #>> '{key,remoteJid}' end)=${nativeChatId}`
          : sql<
            boolean
          >`(case when json_valid(native) then json_extract(native,'$.key.remoteJid') end)=${nativeChatId}`;
        query = query.where(expression =>
          expression.or([predicate, expression("chat_address", "=", nativeChatId)])
        );
      }
      const rows = await query.limit(2).execute();
      if (rows.length > 1) throw new Error("Native media source identity is ambiguous");
      const native = rows[0]?.native;
      if (!native) throw new Error("Native media source unavailable");
      return native;
    });
  }
  async hasSent(requestedAccountId: string, messageId: string): Promise<boolean>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.transaction(async transaction =>
    {
      const predicate = this.storage.engine === "postgresql"
        ? sql<boolean>`native_ids @> ${JSON.stringify([messageId])}::jsonb`
        : sql<boolean>`exists(select 1 from json_each(native_ids) where value=${messageId})`;
      return (await transaction.selectFrom("operation").select("key").where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("account_id", "=", accountId).where(predicate).executeTakeFirst()) !== undefined;
    });
  }
  async materialized(requestedAccountId: string, sourceId: string): Promise<MediaReference | null>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.transaction(async transaction =>
    {
      const row = await transaction.selectFrom("media").select("reference").where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("account_id", "=", accountId).where("source_id", "=", sourceId).executeTakeFirst();
      return row ? MediaReferenceSchema.parse(jsonValue(row.reference)) : null;
    });
  }
  async materialize(
    requestedAccountId: string,
    sourceId: string,
    work: () => Promise<MediaReference>,
  ): Promise<MediaReference>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.transaction(async transaction =>
    {
      if (this.storage.engine === "postgresql")
      {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.workspaceId}:${accountId}:${sourceId}`},0))`
          .execute(transaction);
      }
      const row = await transaction.selectFrom("media").select("reference").where(
        "workspace_id",
        "=",
        this.workspaceId,
      ).where("account_id", "=", accountId).where("source_id", "=", sourceId).executeTakeFirst();
      if (row) return MediaReferenceSchema.parse(jsonValue(row.reference));
      const reference = MediaReferenceSchema.parse(await work());
      await transaction.insertInto("media").values({
        workspace_id: this.workspaceId,
        account_id: accountId,
        source_id: sourceId,
        reference: JSON.stringify(reference),
      }).execute();
      return reference;
    });
  }
  private async pacing(
    transaction: GatewayTransaction,
    lease: AccountLease,
    policy: PacingPolicy,
  ): Promise<AccountPacing>
  {
    const row = await transaction.selectFrom("pacing").selectAll().select(
      sql<string>`cast(daily_date as text)`.as("daily_date"),
    ).where("workspace_id", "=", this.workspaceId).where("account_id", "=", lease.accountId)
      .executeTakeFirst();
    if (!row) throw new Error("Pacing state unavailable");
    return new AccountPacing({
      nextSendAt: new Date(row.next_send_at).getTime(),
      startedAt: new Date(row.started_at).getTime(),
      lastActiveAt: new Date(row.last_active_at).getTime(),
      dailyDate: row.daily_date,
      dailyCount: row.daily_count,
      recentTimes: z.array(z.number().finite()).parse(jsonValue(row.recent_times)),
    }, policy);
  }
  async pace(lease: AccountLease, policy: PacingPolicy, alreadyStarted: boolean): Promise<number>
  {
    return this.transaction(async transaction =>
    {
      await this.assertOwnership(transaction, lease);
      const now = Date.now();
      const pacing = (await this.pacing(transaction, lease, policy))
        .reserve(now, undefined, alreadyStarted);
      await transaction.updateTable("pacing").set({
        next_send_at: new Date(pacing.nextSendAt).toISOString(),
        started_at: new Date(pacing.startedAt).toISOString(),
        last_active_at: new Date(pacing.lastActiveAt).toISOString(),
        recent_times: JSON.stringify(pacing.recentTimes),
        daily_date: pacing.dailyDate,
        daily_count: pacing.dailyCount,
      }).where("workspace_id", "=", this.workspaceId).where("account_id", "=", lease.accountId).execute();
      return Math.max(0, (pacing.recentTimes.at(-1) ?? now) - now);
    });
  }
}
export function operationResult(row: Selectable<OperationTable>): OperationResult
{
  return {
    workspaceId: row.workspace_id,
    accountId: row.account_id,
    key: row.key,
    digest: row.digest,
    nativeIds: z.array(z.string()).parse(jsonValue(row.native_ids)),
    acceptedParts: row.accepted_parts,
    state: OperationStateSchema.parse(row.state),
  };
}
