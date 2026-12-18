import {
  type AccountScope,
  AccountScopeSchema,
  type DeleteContent,
  type EditContent,
  GatewayCloudEventSchema,
  type GatewayObservedMessage,
  GatewayObservedMessageSchema,
  type InboundMessage,
  materializedMessageMediaParts,
  type MediaReference,
  type MessageReference,
  type MessageTarget,
  type OperationResult,
  type OutboundMessage,
  OutboundMessageSchema,
  type ReactionContent,
  verifyGatewayWebhook,
} from "@digows/whatsapp-gateway-contracts";
import {
  type Adapter,
  type AdapterPostableMessage,
  type Attachment,
  type ChatInstance,
  defaultEmojiResolver,
  type EmojiValue,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  Message,
  type RawMessage,
  type ThreadInfo,
  type WebhookOptions,
} from "chat";
import { randomUUID } from "node:crypto";
import { decodeGatewayAction, postableText, projectCard, renderWhatsAppFormatted } from "./formatting.ts";
import {
  decodeGatewayThreadId,
  encodeGatewayThreadId,
  GatewayChatMapping,
  GatewayOutcomeError,
  type GatewayThread,
} from "./mapping.ts";
import { GatewayRemoteClient } from "./remote-client.ts";
/**
 * Another handler owns this event right now. The delivery stays pending, unacknowledged, and is retried: the owner
 * acknowledges it when done, or its lock expires and the next reclaim processes it.
 */
export class GatewayEventBusyError extends Error
{
  constructor(readonly eventId: string)
  {
    super("Gateway event handler is busy; retry delivery");
    this.name = "GatewayEventBusyError";
  }
}
/** Intake bounds shared by the single-account and workspace forms of the Adapter. */
export interface GatewayAdapterIntake
{
  readonly userName?: string;
  readonly webhookSecret?: string;
  readonly maximumWebhookBytes?: number;
  readonly webhookBodyTimeoutMs?: number;
  readonly completedEventRetentionMs?: number;
}
/** The client and native identity of one account the Adapter serves. */
export interface GatewayAccountBinding
{
  readonly client: GatewayRemoteClient;
  readonly nativeJid: string;
}
/** One account: the Adapter owns its client and closes it on disconnect. */
export interface GatewayAdapterConfiguration extends AccountScope, GatewayAccountBinding, GatewayAdapterIntake
{}
/**
 * Every registered account of one workspace. Each thread, observation, attachment and event names its account; the
 * binding of that account serves it, and an account without one is refused. The bindings' clients stay with their
 * owner: disconnect does not close them.
 */
export interface GatewayWorkspaceAdapterConfiguration extends GatewayAdapterIntake
{
  readonly workspaceId: string;
  readonly accounts: (accountId: string) => GatewayAccountBinding | undefined;
}
/** A served account resolved from its binding. */
interface GatewayServedAccount extends GatewayAccountBinding
{
  readonly scope: AccountScope;
  readonly mapping: GatewayChatMapping;
}
export class WhatsAppGatewayAdapter implements Adapter<GatewayThread, GatewayObservedMessage>
{
  readonly name = "whatsapp-gateway";
  readonly userName: string;
  /** The native identity of a single-account Adapter; a workspace Adapter has one per account. */
  readonly botUserId: string | undefined;
  readonly lockScope = "channel" as const;
  private readonly workspaceId: string;
  private readonly accounts: (accountId: string) => GatewayAccountBinding | undefined;
  private readonly singleAccountId: string | undefined;
  private readonly ownedClient: GatewayRemoteClient | undefined;
  private chat: ChatInstance | undefined;
  private closed = false;
  private readonly active = new Set<Promise<void>>();
  constructor(
    private readonly configuration: GatewayAdapterConfiguration | GatewayWorkspaceAdapterConfiguration,
  )
  {
    if ("accounts" in configuration)
    {
      this.workspaceId = AccountScopeSchema.shape.workspaceId.parse(configuration.workspaceId);
      this.accounts = configuration.accounts;
      this.singleAccountId = undefined;
      this.ownedClient = undefined;
      this.botUserId = undefined;
    }
    else
    {
      const scope = AccountScopeSchema.parse({
        workspaceId: configuration.workspaceId,
        accountId: configuration.accountId,
      });
      if (
        configuration.client.scope.workspaceId !== scope.workspaceId
        || configuration.client.scope.accountId !== scope.accountId
      ) throw new Error("Adapter client scope mismatch");
      if (!configuration.nativeJid)
      {
        throw new Error("Adapter requires its authoritative native account identity");
      }
      const binding: GatewayAccountBinding = {
        client: configuration.client,
        nativeJid: configuration.nativeJid,
      };
      this.workspaceId = scope.workspaceId;
      this.accounts = (accountId) => accountId === scope.accountId ? binding : undefined;
      this.singleAccountId = scope.accountId;
      this.ownedClient = configuration.client;
      this.botUserId = configuration.nativeJid;
    }
    this.userName = configuration.userName ?? "whatsapp-agent";
    if (
      configuration.webhookSecret !== undefined
      && (configuration.webhookSecret.length < 32 || configuration.webhookSecret.length > 4096)
    )
    {
      throw new Error("Webhook secret must contain at least 32 characters");
    }
    const maximum = configuration.maximumWebhookBytes ?? 1024 * 1024;
    const bodyTimeout = configuration.webhookBodyTimeoutMs ?? 15000;
    if (!Number.isSafeInteger(bodyTimeout) || bodyTimeout < 1 || bodyTimeout > 60000)
    {
      throw new Error("Invalid webhook body deadline");
    }
    const retention = configuration.completedEventRetentionMs ?? 7 * 86400000;
    if (
      !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 16 * 1024 * 1024
      || !Number.isSafeInteger(retention) || retention < 1
    ) throw new Error("Invalid adapter intake bounds");
  }
  /** The served account of this workspace, or an explicit refusal; never another account in its place. */
  private account(accountId: string): GatewayServedAccount
  {
    const scope = AccountScopeSchema.parse({ workspaceId: this.workspaceId, accountId });
    const binding = this.accounts(scope.accountId);
    if (binding === undefined)
    {
      throw new Error(
        `Gateway account scope mismatch: ${scope.accountId} is not a registered account of this workspace`,
      );
    }
    if (
      binding.client.scope.workspaceId !== scope.workspaceId
      || binding.client.scope.accountId !== scope.accountId
    ) throw new Error("Adapter client scope mismatch");
    if (!binding.nativeJid) throw new Error("Adapter requires its authoritative native account identity");
    return {
      scope,
      client: binding.client,
      nativeJid: binding.nativeJid,
      mapping: new GatewayChatMapping(scope, binding.nativeJid, binding.client),
    };
  }
  private registered(accountId: string): boolean
  {
    const scope = AccountScopeSchema.safeParse({ workspaceId: this.workspaceId, accountId });
    return scope.success && this.accounts(scope.data.accountId) !== undefined;
  }
  private threadAccount(
    threadId: string,
  ): { readonly thread: GatewayThread; readonly account: GatewayServedAccount }
  {
    const thread = decodeGatewayThreadId(threadId);
    if (thread.workspaceId !== this.workspaceId) throw new Error("Gateway thread scope mismatch");
    return { thread, account: this.account(thread.accountId) };
  }
  async initialize(chat: ChatInstance): Promise<void>
  {
    if (this.closed) throw new Error("Adapter is closed");
    if (this.chat && this.chat !== chat) throw new Error("Adapter is already initialized");
    this.chat = chat;
  }
  /**
   * A workspace Adapter's scope is the workspace alone. That is safe because every thread id names its account, and
   * intake runs with `deduplicate: false` under per-account event keys. Enabling Chat's message deduplication would
   * merge two accounts' copies of one group message: its key is `[name, scope, "dedupe:whatsapp-gateway:" + id]`,
   * with no account.
   */
  getConcurrencyScope(): string
  {
    return this.singleAccountId === undefined
      ? this.workspaceId
      : `${this.workspaceId}:${this.singleAccountId}`;
  }
  encodeThreadId(value: GatewayThread): string
  {
    const scope = AccountScopeSchema.parse({ workspaceId: value.workspaceId, accountId: value.accountId });
    if (scope.workspaceId !== this.workspaceId) throw new Error("Gateway thread scope mismatch");
    this.account(scope.accountId);
    return encodeGatewayThreadId(value);
  }
  decodeThreadId(value: string): GatewayThread
  {
    return this.threadAccount(value).thread;
  }
  channelIdFromThreadId(value: string): string
  {
    this.decodeThreadId(value);
    return value;
  }
  isDM(threadId: string): boolean
  {
    return !this.decodeThreadId(threadId).chatId.endsWith("@g.us");
  }
  async openDM(address: string): Promise<string>
  {
    if (address.endsWith("@g.us")) throw new Error("A group is not a direct message");
    if (this.singleAccountId === undefined)
    {
      throw new Error("A workspace Adapter opens a direct message only on a thread that names its account");
    }
    const account = this.account(this.singleAccountId);
    if (address.endsWith("@lid")) return this.encodeThreadId({ ...account.scope, chatId: address });
    const registration = await account.client.lookupContactAddress(account.scope.accountId, address);
    if (registration.status !== "REGISTERED")
    {
      throw new Error(`Contact registration is ${registration.status}`);
    }
    return this.encodeThreadId({ ...account.scope, chatId: registration.resolvedAddress });
  }
  parseMessage(input: GatewayObservedMessage): Message<GatewayObservedMessage>
  {
    const observation = GatewayObservedMessageSchema.parse(input);
    if (observation.workspaceId !== this.workspaceId) throw new Error("Message observation scope mismatch");
    const account = this.account(observation.accountId);
    const raw = observation.message;
    const parsed = account.mapping.parseMessage(raw);
    const stored = materializedMessageMediaParts(raw).map(part =>
    {
      const reference = part.media;
      const attachment: Attachment = {
        type: reference.contentType.startsWith("image/")
          ? "image"
          : reference.contentType.startsWith("video/")
          ? "video"
          : reference.contentType.startsWith("audio/")
          ? "audio"
          : "file",
        mimeType: reference.contentType,
        size: reference.byteSize,
        ...(reference.fileName ? { name: reference.fileName } : {}),
        fetchMetadata: { ...account.scope, storageReference: JSON.stringify(reference) },
        fetchData: async () => Buffer.from(await account.client.readStoredMedia(reference)),
      };
      return attachment;
    });
    return new Message({
      id: parsed.id,
      threadId: parsed.threadId,
      text: parsed.text,
      formatted: parsed.formatted,
      isMention: raw.mentionsReceiver,
      raw: observation,
      attachments: [...parsed.attachments, ...stored],
      author: {
        ...parsed.author,
        isMe: parsed.author.isMe || observation.direction === "OUTBOUND",
        isBot: observation.direction === "OUTBOUND" ? true : parsed.author.isBot,
      },
      metadata: { ...parsed.metadata, edited: observation.edited },
    });
  }
  renderFormatted(content: FormattedContent): string
  {
    return renderWhatsAppFormatted(content);
  }
  async startTyping(threadId: string): Promise<void>
  {
    await this.threadAccount(threadId).account.mapping.startTyping(threadId);
  }
  async endTyping(threadId: string): Promise<void>
  {
    await this.threadAccount(threadId).account.mapping.endTyping(threadId);
  }
  async fetchMessages(threadId: string, options?: FetchOptions): Promise<FetchResult<GatewayObservedMessage>>
  {
    const { thread, account } = this.threadAccount(threadId);
    const page = await account.client.history(thread.chatId, options);
    return {
      messages: page.messages.map(value => this.parseMessage(value)),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }
  async fetchMessage(threadId: string, messageId: string): Promise<Message<GatewayObservedMessage> | null>
  {
    const { thread, account } = this.threadAccount(threadId);
    const value = await account.client.message(thread.chatId, messageId);
    return value && !value.deleted ? this.parseMessage(value) : null;
  }
  async fetchThread(threadId: string): Promise<ThreadInfo>
  {
    const { thread, account } = this.threadAccount(threadId);
    return {
      id: threadId,
      channelId: threadId,
      isDM: this.isDM(threadId),
      metadata: { ...account.scope, chatAddress: thread.chatId, historyCoverage: "GATEWAY_OBSERVED" },
    };
  }
  rehydrateAttachment(attachment: Attachment): Attachment
  {
    const metadata = attachment.fetchMetadata;
    if (metadata?.["storageReference"])
    {
      const accountId = metadata["accountId"];
      if (metadata["workspaceId"] !== this.workspaceId || accountId === undefined)
      {
        throw new Error("Attachment scope mismatch");
      }
      const account = this.account(accountId);
      const reference: unknown = JSON.parse(metadata["storageReference"]);
      return {
        ...attachment,
        fetchData: async () =>
          Buffer.from(await account.client.readStoredMedia(parseMediaReference(reference))),
      };
    }
    if (!metadata) throw new Error("Media fetch identity unavailable");
    const accountId = metadata["accountId"];
    if (metadata["workspaceId"] !== this.workspaceId || accountId === undefined)
    {
      throw new Error("Media fetch scope mismatch");
    }
    return this.account(accountId).mapping.rehydrateAttachment(attachment);
  }
  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<GatewayObservedMessage>>
  {
    return this.postWithKey(threadId, message, randomUUID());
  }
  async postWithKey(
    threadId: string,
    message: AdapterPostableMessage,
    key: string,
    quotedMessage?: MessageReference,
  ): Promise<RawMessage<GatewayObservedMessage>>
  {
    const { thread, account } = this.threadAccount(threadId);
    const base = {
      channel: "WHATSAPP" as const,
      senderAddress: account.nativeJid,
      recipientAddress: thread.chatId,
      idempotencyKey: key,
      ...(quotedMessage ? { quotedMessage } : {}),
    };
    const text = postableText(message);
    const files = typeof message === "object" && "files" in message ? message.files ?? [] : [];
    const attachments = typeof message === "object" && "attachments" in message
      ? message.attachments ?? []
      : [];
    let outbound: OutboundMessage;
    if (files.length || attachments.length)
    {
      if (text === undefined) throw new Error("Files cannot be combined with an interactive card");
      const media: MediaReference[] = [];
      for (const file of files)
      {
        const bytes = file.data instanceof Blob
          ? new Uint8Array(await file.data.arrayBuffer())
          : new Uint8Array(file.data);
        media.push(
          await account.client.upload(
            bytes,
            file.mimeType ?? "application/octet-stream",
            file.filename,
          ),
        );
      }
      for (const attachment of attachments)
      {
        if (!attachment.fetchData)
        {
          throw new Error(
            "An outgoing attachment requires fetchData; external URLs are not silently fetched",
          );
        }
        const bytes = await attachment.fetchData();
        media.push(
          await account.client.upload(
            new Uint8Array(bytes),
            attachment.mimeType ?? "application/octet-stream",
            attachment.name,
          ),
        );
      }
      const first = media[0];
      if (!first) throw new Error("Media content is missing");
      if (media.length === 1)
      {
        outbound = OutboundMessageSchema.parse({
          ...base,
          contentKind: mediaKind(first),
          media: first,
          ...(text ? { caption: text } : {}),
        });
      }
      else
      {
        if (media.some(reference => !["IMAGE", "VIDEO"].includes(mediaKind(reference))))
        {
          throw new Error("Multiple attachments must be image/video album parts");
        }
        outbound = OutboundMessageSchema.parse({
          ...base,
          contentKind: "ALBUM",
          parts: media.map((reference, index) => ({
            contentKind: mediaKind(reference),
            media: reference,
            ...(index === 0 && text ? { caption: text } : {}),
          })),
        });
      }
    }
    else if (text !== undefined) outbound = { ...base, contentKind: "TEXT", text };
    else
    {
      const card = projectCard(message);
      const image = card.imageUrl ? await this.uploadCardImage(account.client, card.imageUrl) : undefined;
      outbound = OutboundMessageSchema.parse({
        ...base,
        contentKind: image ? "CARD" : "BUTTONS",
        text: card.text,
        choices: card.choices,
        ...(image ? { image } : {}),
      });
    }
    return this.postGatewayWithKey(threadId, outbound);
  }
  private async uploadCardImage(client: GatewayRemoteClient, value: string): Promise<MediaReference>
  {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    {
      throw new Error("Expected an HTTP(S) card image URL without credentials");
    }
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Card image body is unavailable");
    const maximum = 32 * 1024 * 1024;
    const chunks: Uint8Array[] = [];
    let size = 0;
    try
    {
      if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "image/jpeg")
      {
        throw new Error("A reply card requires a JPEG image");
      }
      if (Number(response.headers.get("content-length")) > maximum)
      {
        throw new Error("Card image exceeds the byte limit");
      }
      for (;;)
      {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maximum) throw new Error("Card image exceeds the byte limit");
        chunks.push(chunk.value);
      }
      return client.upload(Buffer.concat(chunks, size), "image/jpeg");
    }
    finally
    {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  async executeWithKey(threadId: string, input: OutboundMessage): Promise<OperationResult>
  {
    const message = OutboundMessageSchema.parse(input);
    const { thread, account } = this.threadAccount(threadId);
    if (message.recipientAddress !== thread.chatId || message.senderAddress !== account.nativeJid)
    {
      throw new Error("Outbound message correlation mismatch");
    }
    return account.client.send(account.scope.accountId, message);
  }
  async postGatewayWithKey(
    threadId: string,
    input: OutboundMessage,
  ): Promise<RawMessage<GatewayObservedMessage>>
  {
    const message = OutboundMessageSchema.parse(input);
    const { thread, account } = this.threadAccount(threadId);
    if (message.recipientAddress !== thread.chatId || message.senderAddress !== account.nativeJid)
    {
      throw new Error("Outbound message correlation mismatch");
    }
    if (["EDIT", "DELETE", "REACTION"].includes(message.contentKind))
    {
      throw new Error("Lifecycle operations return an outcome through executeWithKey");
    }
    const operation = await this.executeWithKey(threadId, message);
    if (operation.state !== "ACCEPTED") throw new GatewayOutcomeError(operation);
    const id = operation.nativeIds[0];
    if (!id) throw new Error("Accepted message has no native identity");
    const observation = await account.client.message(thread.chatId, id);
    if (!observation)
    {
      throw new Error("Accepted message snapshot is unavailable; preserve its original operation key");
    }
    return { id, threadId, raw: observation };
  }
  private async target(threadId: string, messageId: string): Promise<MessageTarget>
  {
    const { thread, account } = this.threadAccount(threadId);
    const message = await account.client.message(thread.chatId, messageId);
    if (!message) throw new Error("Message target is not in observed history");
    return {
      channelMessageId: messageId,
      chatAddress: thread.chatId,
      senderAddress: message.message.senderAddress,
    };
  }
  async reply(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<GatewayObservedMessage>>
  {
    return this.postWithKey(threadId, message, randomUUID(), await this.target(threadId, messageId));
  }
  private async action(threadId: string, content: GatewayActionContent): Promise<void>
  {
    const { thread, account } = this.threadAccount(threadId);
    const result = await account.client.send(
      account.scope.accountId,
      OutboundMessageSchema.parse({
        channel: "WHATSAPP",
        senderAddress: account.nativeJid,
        recipientAddress: thread.chatId,
        idempotencyKey: randomUUID(),
        ...content,
      }),
    );
    if (result.state !== "ACCEPTED") throw new GatewayOutcomeError(result);
  }
  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<GatewayObservedMessage>>
  {
    const text = postableText(message);
    if (
      text === undefined
      || (typeof message === "object"
        && (("files" in message && message.files?.length)
          || ("attachments" in message && message.attachments?.length)))
    ) throw new Error("Only text edits are qualified");
    const { account } = this.threadAccount(threadId);
    const target = await this.target(threadId, messageId);
    if (target.senderAddress !== account.nativeJid) throw new Error("Cannot edit another sender's message");
    await this.action(threadId, { contentKind: "EDIT", target, text });
    const edited = await account.client.message(target.chatAddress, messageId);
    if (!edited) throw new Error("Edited message snapshot unavailable");
    return { id: messageId, threadId, raw: edited };
  }
  async deleteMessage(threadId: string, messageId: string): Promise<void>
  {
    await this.action(threadId, { contentKind: "DELETE", target: await this.target(threadId, messageId) });
  }
  async addReaction(threadId: string, messageId: string, emoji: EmojiValue | string): Promise<void>
  {
    await this.action(threadId, {
      contentKind: "REACTION",
      target: await this.target(threadId, messageId),
      emoji: defaultEmojiResolver.toGChat(emoji),
    });
  }
  async removeReaction(threadId: string, messageId: string, _emoji: EmojiValue | string): Promise<void>
  {
    await this.action(threadId, {
      contentKind: "REACTION",
      target: await this.target(threadId, messageId),
      emoji: "",
    });
  }
  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response>
  {
    if (!this.configuration.webhookSecret)
    {
      return new Response("Webhook intake is not configured", { status: 503 });
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    let body: Uint8Array | null;
    try
    {
      body = await boundedWebhookBody(
        request,
        this.configuration.maximumWebhookBytes ?? 1024 * 1024,
        this.configuration.webhookBodyTimeoutMs ?? 15000,
      );
    }
    catch (error)
    {
      return new Response(null, { status: error instanceof GatewayWebhookBodyTimeout ? 408 : 400 });
    }
    if (!body) return new Response(null, { status: 413 });
    const eventId = request.headers.get("x-gateway-event-id") ?? "";
    const valid = await verifyGatewayWebhook(this.configuration.webhookSecret, {
      eventId,
      timestamp: request.headers.get("x-gateway-timestamp") ?? "",
      signature: request.headers.get("x-gateway-signature") ?? "",
    }, body);
    if (!valid) return new Response(null, { status: 401 });
    let input: unknown;
    try
    {
      input = JSON.parse(new TextDecoder().decode(body));
    }
    catch
    {
      return new Response(null, { status: 400 });
    }
    const parsed = GatewayCloudEventSchema.safeParse(input);
    if (!parsed.success || parsed.data.id !== eventId) return new Response(null, { status: 400 });
    const event = parsed.data;
    if (event.workspaceid !== this.workspaceId || !this.registered(event.accountid))
    {
      return new Response(null, { status: 403 });
    }
    try
    {
      await this.processGatewayEvent(event, options);
      return new Response(null, { status: 204 });
    }
    catch
    {
      return new Response(null, { status: 503 });
    }
  }
  async processGatewayEvent(input: unknown, options?: WebhookOptions): Promise<void>
  {
    if (this.closed || !this.chat) throw new Error("Adapter is not initialized or is closed");
    const event = GatewayCloudEventSchema.parse(input);
    if (event.workspaceid !== this.workspaceId) throw new Error("Event account scope mismatch");
    const account = this.account(event.accountid);
    if (event.type !== "com.digows.whatsapp.message.received.v1") return;
    const task = this.processReceived(event.id, account, event.data.message, options);
    this.active.add(task);
    try
    {
      await task;
    }
    finally
    {
      this.active.delete(task);
    }
  }
  private async processReceived(
    eventId: string,
    account: GatewayServedAccount,
    raw: InboundMessage,
    options?: WebhookOptions,
  ): Promise<void>
  {
    const chat = this.chat;
    if (!chat) throw new Error("Adapter is not initialized");
    const state = chat.getState();
    const threadId = encodeGatewayThreadId({ ...account.scope, chatId: raw.chatAddress });
    // The event keys of each account keep their single-account form: `<workspace>:<account>`.
    const intakeScope = `${account.scope.workspaceId}:${account.scope.accountId}`;
    const completedKey = `${intakeScope}:gateway-completed:${eventId}`;
    if (await state.get(completedKey)) return;
    // One owner per event, not per chat: the messages of one chat are handled concurrently, and the consumer
    // decides how a newer message supersedes an earlier run.
    const lock = await state.acquireLock(`${intakeScope}:gateway-intake:${eventId}`, 30000);
    if (!lock) throw new GatewayEventBusyError(eventId);
    let lost = false;
    let renewal: Promise<void> = Promise.resolve();
    const timer = setInterval(() =>
    {
      renewal = renewal.then(async () =>
      {
        if (!await state.extendLock(lock, 30000)) lost = true;
      }).catch(() =>
      {
        lost = true;
      });
    }, 10000);
    timer.unref();
    try
    {
      if (await state.get(completedKey)) return;
      const webhookOptions: WebhookOptions = { ...options, deduplicate: false, propagateHandlerErrors: true };
      const observation: GatewayObservedMessage = {
        workspaceId: account.scope.workspaceId,
        accountId: account.scope.accountId,
        direction: "INBOUND",
        message: raw,
        observedAt: new Date().toISOString(),
        timestampSource: "PROVIDER",
        edited: raw.contentKind === "EDIT",
        deleted: false,
      };
      const parsed = this.parseMessage(observation);
      const user = parsed.author;
      if (raw.contentKind === "SELECTION")
      {
        const action = decodeGatewayAction(raw.optionId);
        await chat.processAction({
          adapter: this,
          actionId: action.id,
          messageId: raw.originatingChannelMessageId,
          threadId,
          user,
          raw,
          ...(action.value !== undefined ? { value: action.value } : {}),
        }, webhookOptions);
      }
      else if (raw.contentKind === "REACTION")
      {
        await chat.processReaction({
          adapter: this,
          added: raw.emoji !== "",
          emoji: defaultEmojiResolver.fromGChat(raw.emoji),
          rawEmoji: raw.emoji,
          messageId: raw.target.channelMessageId,
          threadId,
          user,
          raw,
        }, webhookOptions);
      }
      else if (raw.contentKind === "DELETE")
      {
        await chat.processMessageDeleted({
          adapter: this,
          channelId: threadId,
          messageId: raw.target.channelMessageId,
          threadId,
          deletedAt: new Date(raw.occurredAt),
          raw,
        }, webhookOptions);
      }
      else if (raw.contentKind === "EDIT")
      {
        const { target, ...content } = raw;
        const retained = await account.client.message(target.chatAddress, target.channelMessageId);
        const edited = this.parseMessage({
          ...observation,
          direction: retained?.message.senderAddress === target.senderAddress
            ? retained.direction
            : observation.direction,
          message: {
            ...content,
            contentKind: "TEXT",
            channelMessageId: target.channelMessageId,
            senderAddress: target.senderAddress,
            chatAddress: target.chatAddress,
          },
        });
        await chat.processMessageUpdated({ adapter: this, threadId, message: edited }, webhookOptions);
      }
      else await chat.processMessage(this, threadId, parsed, webhookOptions);
      await renewal;
      if (lost || !await state.extendLock(lock, 30000))
      {
        throw new Error("Gateway event ownership was lost during the handler");
      }
      await state.set(completedKey, true, this.configuration.completedEventRetentionMs ?? 7 * 86400000);
    }
    finally
    {
      clearInterval(timer);
      await renewal;
      await state.releaseLock(lock);
    }
  }
  async disconnect(): Promise<void>
  {
    this.closed = true;
    await Promise.allSettled([...this.active]);
    await this.ownedClient?.close();
  }
}
type GatewayActionContent = EditContent | DeleteContent | ReactionContent;
function mediaKind(reference: MediaReference): "IMAGE" | "VIDEO" | "AUDIO" | "FILE"
{
  return reference.contentType.startsWith("image/")
    ? "IMAGE"
    : reference.contentType.startsWith("video/")
    ? "VIDEO"
    : reference.contentType.startsWith("audio/")
    ? "AUDIO"
    : "FILE";
}
import { MediaReferenceSchema } from "@digows/whatsapp-gateway-contracts";
function parseMediaReference(input: unknown): MediaReference
{
  return MediaReferenceSchema.parse(input);
}
class GatewayWebhookBodyTimeout extends Error
{}
async function boundedWebhookBody(
  request: Request,
  maximumBytes: number,
  timeoutMs: number,
): Promise<Uint8Array | null>
{
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let expired = false;
  const cancel = (): void =>
  {
    expired = true;
    void reader.cancel().catch(() => undefined);
  };
  const timer = setTimeout(cancel, timeoutMs);
  request.signal.addEventListener("abort", cancel, { once: true });
  try
  {
    for (;;)
    {
      const chunk = await reader.read();
      if (expired || request.signal.aborted) throw new GatewayWebhookBodyTimeout();
      if (chunk.done) return Buffer.concat(chunks, size);
      size += chunk.value.byteLength;
      if (size > maximumBytes)
      {
        await reader.cancel();
        return null;
      }
      chunks.push(chunk.value);
    }
  }
  finally
  {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
