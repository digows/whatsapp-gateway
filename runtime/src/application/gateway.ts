import {
  type Account,
  type ContactRegistration,
  ContactRegistrationSchema,
  type GatewayGroupEntry,
  GatewayIdentifierSchema,
  type GatewayOperations,
  materializedMessageMediaParts,
  type MediaReference,
  MediaReferenceSchema,
  type OperationResult,
  type OutboundMessage,
  OutboundMessageSchema,
} from "@digows/whatsapp-gateway-contracts";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import pino, { type Logger } from "pino";
import { z } from "zod";
import type { WhatsAppConnection } from "../domain/connection.ts";
import { AccountOwnedError, DailyLimitReachedError, SendInterruptedError } from "../domain/errors.ts";
import { type AccountLease, type GatewayStore } from "../domain/gateway-store.ts";
import { defaultMaximumMediaBytes } from "../domain/media-bytes.ts";
import { decodeWhatsAppMediaSource, type WhatsAppMediaSourceIdentity } from "../domain/media-source.ts";
import type { IMediaRepository } from "../domain/media-storage.ts";
import type { OpenedMedia } from "../domain/media-stream.ts";
import { outboundPartCount } from "../domain/outbound-parts.ts";
import { SendAttempt } from "../domain/send-attempt.ts";
import { SendOperation } from "../domain/send-operation.ts";
import { BaileysMediaRepository } from "../infrastructure/baileys/baileys-media-repository.ts";
import {
  BaileysTypingActivity,
  baileysTypingConfiguration,
} from "../infrastructure/baileys/baileys-typing-activity.ts";
export const GatewayConfigurationSchema = z.object({
  maximumMediaBytes: z.number().int().positive().max(256 * 1024 * 1024).default(defaultMaximumMediaBytes),
  mediaTimeoutMs: z.number().int().positive().max(60000).default(60000),
  /** Parent of the private per-read directories that hold streamed media until its consumer closes it. */
  mediaTemporaryDirectory: z.string().min(1).optional(),
  minimumDelayMs: z.number().int().nonnegative().default(1500),
  maximumDelayMs: z.number().int().nonnegative().default(5000),
  dailyMaximum: z.number().int().positive().default(1500),
  sendTimeoutMs: z.number().int().positive().max(60000).default(10000),
  typingDelayMs: z.number().int().nonnegative().max(5000).default(400),
  initialTypingDelayMs: z.number().int().nonnegative().max(2147483647).default(2000),
  sendRateLimit: z.number().int().positive().default(8),
  sendRatePeriodMs: z.number().int().positive().default(60000),
  firstDayLimit: z.number().int().positive().default(60),
  growthFactor: z.number().positive().default(1.6),
  warmUpDays: z.number().int().positive().default(7),
  inactivityMs: z.number().int().positive().default(168 * 3600000),
  /** How long an unpaired session waits for its QR scan or pairing code before it stops. */
  pairingTimeoutMs: z.number().int().positive().max(600000).default(30000),
}).strict().refine(
  value => value.maximumDelayMs >= value.minimumDelayMs,
  "Maximum send delay is below minimum",
);
export type GatewayConfiguration = z.infer<typeof GatewayConfigurationSchema>;
export type GatewayConfigurationInput = z.input<typeof GatewayConfigurationSchema>;
export type GatewayAccountLeaseGuard = (lease: AccountLease) => Promise<void>;
export type GatewayConnectionFactory = (account: Account, lease: AccountLease) => WhatsAppConnection;
class HostedAccount
{
  private queue: Promise<void> = Promise.resolve();
  private readonly controller = new AbortController();
  private readonly activities = new Map<string, BaileysTypingActivity>();
  private closing: Promise<void> | undefined;
  private quarantined = false;
  constructor(
    readonly lease: AccountLease,
    readonly connection: WhatsAppConnection,
    private readonly store: GatewayStore,
    private readonly configuration: GatewayConfiguration,
    private readonly logger: Logger,
  )
  {}
  async start(): Promise<void>
  {
    this.lease.onLost = () =>
    {
      this.logger.warn({ event: "gateway_account_ownership_lost", accountId: this.lease.accountId });
      void this.close().catch(() =>
      {
        this.logger.error({ event: "gateway_account_cleanup_failed", accountId: this.lease.accountId });
      });
      // Another gateway may connect now, so this one does not wait for the send in progress; `close` reports a failure.
      void this.connection.stop().catch(() => undefined);
    };
    await this.connection.start(await this.store.account(this.lease.accountId), {
      state: async (state, jid, qr, pairingCode) =>
      {
        if (state !== "CONNECTED")
        {
          await Promise.allSettled([...this.activities.values()].map(activity => activity.stop()));
        }
        await this.store.setState(this.lease, state, jid, qr, pairingCode);
        this.logger.info({
          event: "gateway_session_state",
          state,
          identityAvailable: Boolean(jid),
          qrAvailable: Boolean(qr),
          pairingCodeAvailable: Boolean(pairingCode),
        });
      },
      receipt: observation => this.store.recordReceipt(this.lease, observation),
      groupMembershipChanged: change => this.store.recordGroupMembership(this.lease, change),
      rejected: async (native, errorName) =>
      {
        await this.store.retainFailure(this.lease, native, errorName);
        this.logger.warn({
          event: "gateway_message_normalization_failed",
          accountId: this.lease.accountId,
          errorName,
        });
      },
      received: async (message, native) =>
      {
        // A closing account still keeps what arrives: refusing it would close the socket under the send it waits for.
        if (!this.lease.alive) throw new Error("Account ownership lost");
        if (
          message.senderAddress === message.receivingAddress
          && await this.store.hasSent(this.lease.accountId, message.channelMessageId)
        ) return;
        await this.store.retain(this.lease, message, native);
        if (!this.lease.alive || this.controller.signal.aborted) return;
        if (message.senderAddress === message.receivingAddress)
        {
          await this.activities.get(message.chatAddress)?.stop();
        }
        else if (
          message.contentKind === "TEXT" && !message.chatAddress.endsWith("@g.us")
          && !this.activities.has(message.chatAddress) && this.activities.size < 32
        )
        {
          const remainingMs = baileysTypingConfiguration.heartbeatTtlMs
            - Math.max(0, Date.now() - Date.parse(message.occurredAt));
          if (remainingMs <= 0) return;
          const typing = await this.typing(message.chatAddress);
          void typing.start(remainingMs, this.configuration.initialTypingDelayMs).then(() =>
            typing.heartbeat()
          );
        }
      },
    });
  }
  run<Result>(work: () => Promise<Result>): Promise<Result>
  {
    const result = this.queue.then(() =>
    {
      if (this.controller.signal.aborted || !this.lease.alive) throw new Error("Account ownership lost");
      return work();
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
  private async typing(chat: string): Promise<BaileysTypingActivity>
  {
    const previous = this.activities.get(chat);
    if (previous) await previous.stop();
    if (this.activities.size >= 32)
    {
      const oldest = this.activities.values().next().value;
      if (oldest) await oldest.stop();
    }
    const activity: BaileysTypingActivity = new BaileysTypingActivity(
      { sendPresenceUpdate: async (state) => this.connection.presence(chat, state === "composing") },
      chat,
      {
        ...baileysTypingConfiguration,
        minimumDelayMs: this.configuration.typingDelayMs,
        maximumDelayMs: this.configuration.typingDelayMs,
      },
      this.logger,
      () =>
      {
        if (this.activities.get(chat) === activity) this.activities.delete(chat);
      },
      () =>
      {
        const current = this.activities.get(chat);
        return (current === undefined || current === activity) && this.lease.alive;
      },
    );
    this.activities.set(chat, activity);
    return activity;
  }
  async presence(chat: string, composing: boolean): Promise<void>
  {
    if (this.controller.signal.aborted || !this.lease.alive || this.quarantined)
    {
      throw new Error("Account ownership unavailable");
    }
    if (composing)
    {
      const activity = await this.typing(chat);
      await activity.start(30000);
      void activity.heartbeat();
    }
    else
    {
      const activity = this.activities.get(chat);
      if (activity) await activity.stop();
      else await this.connection.presence(chat, false);
    }
  }
  async send(input: OutboundMessage): Promise<OperationResult>
  {
    try
    {
      return await this.perform(input);
    }
    catch (error)
    {
      // The next owner repeats the key: what was written it finds ACCEPTED or UNKNOWN, and only the rest goes out.
      if (!this.controller.signal.aborted || error instanceof DailyLimitReachedError) throw error;
      throw new SendInterruptedError({ cause: error });
    }
  }
  private perform(input: OutboundMessage): Promise<OperationResult>
  {
    return this.run(async () =>
    {
      const operation = await this.store.reserve(
        this.lease,
        input,
        outboundPartCount(input),
        this.configuration,
      );
      if (!operation.is("PENDING")) return operation.snapshot();
      if (this.quarantined) throw new Error("Account recovery required after UNKNOWN");
      const account = await this.store.account(this.lease.accountId);
      if (account.state !== "CONNECTED") throw new Error("Account is not connected");
      if (account.nativeJid !== input.senderAddress)
      {
        throw new Error("Sending account identity does not match");
      }
      for (let index = operation.acceptedParts; index < operation.nativeIds.length; index++)
      {
        const id = operation.nativeIds[index];
        const parent = operation.nativeIds[0];
        if (!id || !parent) throw new Error("Reserved send ID unavailable");
        let prepared: Awaited<ReturnType<WhatsAppConnection["prepare"]>>;
        try
        {
          prepared = await this.connection.prepare({ ...input, idempotencyKey: parent }, index, id);
        }
        catch (error)
        {
          if (this.lease.alive && !this.controller.signal.aborted)
          {
            operation.failPreparation();
            await this.store.save(this.lease, operation);
          }
          throw error;
        }
        await this.activities.get(prepared.recipientAddress)?.stop();
        const waitMs = await this.store.pace(
          this.lease,
          this.configuration,
          operation.acceptedParts > 0,
        );
        await delay(waitMs, undefined, { signal: this.controller.signal });
        const typing = await this.typing(prepared.recipientAddress);
        await typing.start(this.configuration.sendTimeoutMs);
        try
        {
          await typing.waitBeforeSend();
          if (this.controller.signal.aborted) throw new Error("Account is stopping");
          operation.dispatch(index);
          await this.store.save(this.lease, operation);
          const attempt = new SendAttempt();
          const sending = this.connection.send(prepared, attempt);
          try
          {
            const receipt = await bounded(sending, this.configuration.sendTimeoutMs);
            attempt.dispatch();
            const accepted = SendOperation.restore(operation.snapshot());
            accepted.accept(index);
            await this.store.save(this.lease, accepted, {
              message: input,
              chatAddress: prepared.recipientAddress,
              index,
              native: receipt?.native ?? null,
              ...(receipt?.occurredAt === undefined ? {} : { occurredAt: receipt.occurredAt }),
            });
            operation.accept(index);
          }
          catch (error)
          {
            if (operation.is("IN_FLIGHT") && attempt.cancel())
            {
              const stopping = this.controller.signal.aborted;
              if (stopping) operation.interrupted();
              else operation.notSent();
              const context = {
                accountId: this.lease.accountId,
                operationKeyDigest: createHash("sha256").update(operation.key).digest("hex"),
              };
              const timedOut = error instanceof SendTimeoutError;
              if (stopping) this.logger.info({ event: "gateway_send_interrupted", ...context });
              else this.logger.warn({ event: "gateway_send_not_sent", ...context, timedOut });
              // Baileys may still be waiting for WhatsApp; the cancelled attempt stops it before it writes.
              if (timedOut)
              {
                void sending.catch(() =>
                  this.logger.info({ event: "gateway_cancelled_send_ended", ...context })
                );
              }
              if (this.lease.alive) await this.store.save(this.lease, operation);
            }
            else if (operation.is("IN_FLIGHT"))
            {
              operation.unknown();
              this.quarantined = true;
              this.logger.warn({
                event: "gateway_send_unknown",
                accountId: this.lease.accountId,
                operationKeyDigest: createHash("sha256").update(operation.key).digest("hex"),
              });
              try
              {
                if (this.lease.alive) await this.store.save(this.lease, operation);
              }
              finally
              {
                await this.connection.stop();
                if (this.lease.alive) await this.store.setState(this.lease, "FAILED");
              }
            }
            throw error;
          }
        }
        catch (error)
        {
          if (!operation.is("UNKNOWN")) throw error;
        }
        finally
        {
          await typing.stop();
        }
        if (operation.is("UNKNOWN")) break;
      }
      return operation.snapshot();
    });
  }
  async close(): Promise<void>
  {
    this.closing ??= (async () =>
    {
      this.controller.abort();
      await Promise.allSettled([...this.activities.values()].map(activity => activity.stop()));
      try
      {
        // A send that is being written still ends ACCEPTED, instead of in a doubt that only this stop would cause.
        if (this.lease.alive)
        {
          await bounded(this.queue, this.configuration.sendTimeoutMs).catch(() => undefined);
        }
        await this.connection.stop();
        await this.queue;
        if (this.lease.alive) await this.store.setState(this.lease, "STOPPED");
      }
      finally
      {
        await this.lease.release();
      }
    })();
    return this.closing;
  }
}
export class Gateway implements GatewayOperations
{
  private readonly accounts = new Map<string, Promise<HostedAccount>>();
  private closed = false;
  private readonly configuration: GatewayConfiguration;
  constructor(
    private readonly store: GatewayStore,
    private readonly factory: GatewayConnectionFactory,
    configuration: GatewayConfigurationInput = {},
    private readonly media?: IMediaRepository,
    private readonly logger: Logger = pino(),
  )
  {
    this.configuration = GatewayConfigurationSchema.parse(configuration);
  }
  async start(requestedAccountId: string, guard?: GatewayAccountLeaseGuard): Promise<void>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    if (this.closed) throw new Error("Gateway is closed");
    let pending = this.accounts.get(accountId);
    if (pending && guard) throw new AccountOwnedError();
    if (!pending)
    {
      pending = (async () =>
      {
        const lease = await this.store.acquire(accountId);
        let hosted: HostedAccount | undefined;
        try
        {
          await guard?.(lease);
          if (!lease.alive) throw new Error("Account ownership lost during start");
          hosted = new HostedAccount(
            lease,
            this.factory(await this.store.account(accountId), lease),
            this.store,
            this.configuration,
            this.logger.child({
              workspaceId: this.store.workspaceId,
              accountId,
              generation: lease.generation,
            }),
          );
          await hosted.start();
          return hosted;
        }
        catch (error)
        {
          if (hosted) await hosted.close();
          else await lease.release();
          throw error;
        }
      })();
      this.accounts.set(accountId, pending);
    }
    try
    {
      await pending;
    }
    catch (error)
    {
      if (this.accounts.get(accountId) === pending) this.accounts.delete(accountId);
      throw error;
    }
  }
  async restore(): Promise<void>
  {
    for (const account of await this.store.accounts())
    {
      const serialized = await this.store.readAuthentication(account.accountId, "credentials", "default");
      const value: unknown = serialized === null ? null : JSON.parse(serialized);
      // Paired once WhatsApp signed the device identity; a pairing code request alone already names the number.
      if (typeof value !== "object" || value === null || !("account" in value) || !value.account) continue;
      try
      {
        await this.start(account.accountId);
      }
      catch (error)
      {
        if (!(error instanceof AccountOwnedError)) throw error;
      }
    }
  }
  async restart(requestedAccountId: string): Promise<void>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    await this.stop(accountId);
    await this.start(accountId);
  }
  private async hosted(requestedAccountId: string): Promise<HostedAccount>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    const pending = this.accounts.get(accountId);
    if (!pending) throw new Error("Account is not owned here");
    return pending;
  }
  async ownership(requestedAccountId: string): Promise<AccountLease>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return (await this.hosted(accountId)).lease;
  }
  async send(requestedAccountId: string, input: OutboundMessage): Promise<OperationResult>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    const message = OutboundMessageSchema.parse(input);
    for (const part of materializedMessageMediaParts(message))
    {
      if (!part.media.storageKey.startsWith(`media/whatsapp/${this.store.workspaceId}/${accountId}/`))
      {
        throw new Error("Outbound media scope mismatch");
      }
    }
    return (await this.hosted(accountId)).send(message);
  }
  async lookupContactAddress(requestedAccountId: string, address: string): Promise<ContactRegistration>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    const hosted = await this.hosted(accountId);
    const result = ContactRegistrationSchema.parse(await hosted.connection.lookupContactAddress(address));
    if (result.workspaceId !== this.store.workspaceId || result.accountId !== accountId)
    {
      throw new Error("Contact lookup result scope mismatch");
    }
    return result;
  }
  async groupName(requestedAccountId: string, chatAddress: string): Promise<string>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return (await this.hosted(accountId)).connection.readGroupName(chatAddress);
  }
  /** Every group chat the account takes part in; like groupName, only its session owner answers. */
  async groups(requestedAccountId: string): Promise<readonly GatewayGroupEntry[]>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return (await this.hosted(accountId)).connection.listGroups();
  }
  async operation(requestedAccountId: string, key: string): Promise<OperationResult>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    return this.store.operation(accountId, key);
  }
  async presence(requestedAccountId: string, chat: string, composing: boolean): Promise<void>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    const hosted = await this.hosted(accountId);
    if (!hosted.lease.alive) throw new Error("Account ownership lost");
    await hosted.presence(chat, composing);
  }
  async uploadMedia(
    requestedAccountId: string,
    bytes: Uint8Array,
    contentType: string,
    fileName?: string,
  ): Promise<MediaReference>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    await this.store.account(accountId);
    if (!this.media) throw new Error("Media storage is not configured");
    if (bytes.byteLength > this.configuration.maximumMediaBytes)
    {
      throw new Error("Media exceeds configured byte limit");
    }
    const metadata = z.object({
      contentType: z.string().min(1).max(256),
      fileName: z.string().min(1).max(512).optional(),
    }).parse({ contentType, fileName });
    const digest = createHash("sha256").update(JSON.stringify(metadata)).update(bytes).digest("hex");
    return this.media.write(
      `media/whatsapp/${this.store.workspaceId}/${accountId}/uploads/${digest}`,
      bytes,
      metadata.contentType,
      metadata.fileName,
    );
  }
  async readStoredMedia(requestedAccountId: string, input: MediaReference): Promise<Uint8Array>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    const reference = MediaReferenceSchema.parse(input);
    if (!this.media) throw new Error("Media storage is not configured");
    if (!reference.storageKey.startsWith(`media/whatsapp/${this.store.workspaceId}/${accountId}/`))
    {
      throw new Error("Media scope mismatch");
    }
    if (reference.byteSize > this.configuration.maximumMediaBytes)
    {
      throw new Error("Media exceeds configured byte limit");
    }
    return this.media.read(reference, this.configuration.maximumMediaBytes);
  }
  private mediaIdentity(requestedAccountId: string, sourceId: string)
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    const identity = decodeWhatsAppMediaSource(sourceId);
    if (identity.accountId !== accountId || identity.workspaceId !== this.store.workspaceId)
    {
      throw new Error("Media scope mismatch");
    }
    return { accountId, identity };
  }
  private mediaRepository(): BaileysMediaRepository
  {
    return new BaileysMediaRepository(
      this.media,
      this.configuration.maximumMediaBytes,
      this.configuration.mediaTimeoutMs,
    );
  }
  /** Reuses an existing materialization or materializes the native source once into gateway storage. */
  private async materializedMedia(
    accountId: string,
    sourceId: string,
    identity: WhatsAppMediaSourceIdentity,
  ): Promise<MediaReference>
  {
    const legacyNative = identity.chatId === undefined
      ? await this.store.native(accountId, identity.messageId)
      : undefined;
    const cached = await this.store.materialized(accountId, sourceId);
    if (cached)
    {
      if (cached.byteSize > this.configuration.maximumMediaBytes)
      {
        throw new Error("Media exceeds configured byte limit");
      }
      return cached;
    }
    // Read the native envelope before materialize: its callback runs inside the store's exclusive section.
    const native = legacyNative ?? await this.store.native(accountId, identity.messageId, identity.chatId);
    const reference = await this.store.materialize(
      accountId,
      sourceId,
      async () => this.mediaRepository().materialize(identity, native),
    );
    if (reference.byteSize > this.configuration.maximumMediaBytes)
    {
      throw new Error("Media exceeds configured byte limit");
    }
    return reference;
  }
  async readMedia(requestedAccountId: string, sourceId: string): Promise<Uint8Array>
  {
    const { accountId, identity } = this.mediaIdentity(requestedAccountId, sourceId);
    if (!this.media)
    {
      return this.mediaRepository().read(
        identity,
        await this.store.native(accountId, identity.messageId, identity.chatId),
      );
    }
    const reference = await this.materializedMedia(accountId, sourceId, identity);
    return this.media.read(reference, this.configuration.maximumMediaBytes);
  }
  /**
   * Opens media as a stream of verified bytes. Direct mode downloads into a private temporary directory,
   * authenticates and checks the media before exposing it, and removes the directory when the stream closes.
   */
  async openMedia(requestedAccountId: string, sourceId: string, signal?: AbortSignal): Promise<OpenedMedia>
  {
    const { accountId, identity } = this.mediaIdentity(requestedAccountId, sourceId);
    signal?.throwIfAborted();
    if (this.media)
    {
      const reference = await this.materializedMedia(accountId, sourceId, identity);
      return {
        byteSize: reference.byteSize,
        contentType: reference.contentType,
        ...(reference.fileName === undefined ? {} : { fileName: reference.fileName }),
        stream: abortWith(
          await this.media.open(reference, this.configuration.maximumMediaBytes, signal),
          signal,
        ),
      };
    }
    const directory = await mkdtemp(join(this.configuration.mediaTemporaryDirectory ?? tmpdir(), "media-"));
    const release = async (): Promise<void> =>
    {
      try
      {
        await rm(directory, { recursive: true, force: true });
      }
      catch (error)
      {
        this.logger.error({ event: "gateway_media_cleanup_failed", accountId, error });
      }
    };
    try
    {
      const native = await this.store.native(accountId, identity.messageId, identity.chatId);
      const opened = await this.mediaRepository().open(identity, native, directory, signal);
      const stream = abortWith(createReadStream(opened.file.path), signal);
      stream.once("close", () => void release());
      return {
        byteSize: opened.file.byteSize,
        contentType: opened.source.contentType,
        ...(opened.source.fileName === undefined ? {} : { fileName: opened.source.fileName }),
        stream,
      };
    }
    catch (error)
    {
      await release();
      throw error;
    }
  }
  async stop(requestedAccountId: string): Promise<void>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    const pending = this.accounts.get(accountId);
    if (!pending) return;
    try
    {
      await (await pending).close();
    }
    finally
    {
      if (this.accounts.get(accountId) === pending) this.accounts.delete(accountId);
    }
  }
  async close(): Promise<void>
  {
    this.closed = true;
    const results = await Promise.allSettled([...this.accounts.keys()].map(id => this.stop(id)));
    const failures = results.filter(result => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures, "Gateway shutdown failed");
  }
}
/**
 * The caller's signal governs the whole read, including after the verified stream is returned. The stream is
 * destroyed with the abort reason, so a later reader still observes the abort; the abort's own error emission
 * is absorbed because a caller that cancels may legitimately stop listening.
 */
function abortWith<Stream extends Readable>(stream: Stream, signal: AbortSignal | undefined): Stream
{
  if (signal === undefined) return stream;
  const abort = (): void =>
  {
    const reason = signal.reason instanceof Error ? signal.reason : new Error("Media read aborted");
    stream.once("error", error =>
    {
      if (error !== reason) throw error;
    });
    stream.destroy(reason);
  };
  if (signal.aborted)
  {
    abort();
    return stream;
  }
  signal.addEventListener("abort", abort, { once: true });
  stream.once("close", () => signal.removeEventListener("abort", abort));
  return stream;
}
class SendTimeoutError extends Error
{
  constructor()
  {
    super("WhatsApp did not finish the send in time");
  }
}
async function bounded<Value>(promise: Promise<Value>, timeoutMs: number): Promise<Value>
{
  let timer: ReturnType<typeof setTimeout> | undefined;
  try
  {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) =>
      {
        timer = setTimeout(() => reject(new SendTimeoutError()), timeoutMs);
      }),
    ]);
  }
  finally
  {
    clearTimeout(timer);
  }
}
