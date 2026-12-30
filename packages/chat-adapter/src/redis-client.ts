import {
  type AccountScope,
  AccountScopeSchema,
  type GatewayCloudEvent,
  GatewayCloudEventSchema,
  type GatewayQueryCloudEvent,
  GatewayQueryCloudEventSchema,
  gatewayStreamNames,
} from "@digows/whatsapp-gateway-contracts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "redis";
import { z } from "zod";
import {
  assertCorrelation,
  commandFailure,
  type GatewayRemoteRequest,
  GatewayRemoteRequestError,
  GatewayRemoteRequestSchema,
  type GatewayRemoteResponse,
  type GatewayRemoteWire,
} from "./remote-client.ts";
/** What still correlates a result this package cannot read: a newer gateway may send values it does not know. */
const UnreadableResultSchema = z.looseObject({
  data: z.looseObject({
    requestId: z.string(),
    failure: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable().catch(null).default(null),
  }),
});
export interface GatewayRedisClientConfiguration extends AccountScope
{
  readonly url: string;
  readonly prefix?: string;
  /** Stable, exclusive to this consumer application instance; separate from the gateway group. */
  readonly resultGroup: string;
  readonly timeoutMs?: number;
  /** How long every consumer of another result group must have been idle before it is removed; tests shorten it. */
  readonly staleGroupMs?: number;
}
/**
 * A live reader reads every 25 ms, and its longest gap between two reads is one request timeout (at most 300 s) or
 * the 30 s after which results are claimed back. A group none of whose consumers has tried to read for far longer
 * than that belongs to an instance that ended without closing its client.
 */
const defaultStaleGroupMs = 10 * 60 * 1000;
interface PendingResponse
{
  readonly request: GatewayRemoteRequest;
  readonly resolve: (value: GatewayRemoteResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}
export class GatewayRedisClient implements GatewayRemoteWire
{
  readonly scope: AccountScope;
  private readonly client;
  private readonly streams;
  private readonly consumer = randomUUID();
  private readonly timeoutMs: number;
  private readonly staleGroupMs: number;
  private readonly pending = new Map<string, PendingResponse>();
  private starting: Promise<void> | undefined;
  private loop: Promise<void> | undefined;
  private readonly controller = new AbortController();
  constructor(private readonly configuration: GatewayRedisClientConfiguration)
  {
    this.scope = AccountScopeSchema.parse({
      workspaceId: configuration.workspaceId,
      accountId: configuration.accountId,
    });
    this.streams = gatewayStreamNames(configuration.prefix ?? "gateway:v1", this.scope);
    z.string().min(1).max(128).parse(configuration.resultGroup);
    this.timeoutMs = z.number().int().positive().max(300000).parse(configuration.timeoutMs ?? 120000);
    this.staleGroupMs = z.number().int().positive().parse(configuration.staleGroupMs ?? defaultStaleGroupMs);
    this.client = createClient({
      url: configuration.url,
      disableOfflineQueue: true,
      socket: { reconnectStrategy: false, connectTimeout: 5000 },
    });
    this.client.on(
      "error",
      () => this.failPending("Redis result connection failed; preserve operation identities"),
    );
  }
  async start(): Promise<void>
  {
    if (this.controller.signal.aborted) throw new Error("Redis gateway client is closed");
    this.starting ??= (async () =>
    {
      await this.client.connect();
      await this.createGroup();
      await this.removeStaleGroups().catch(() => undefined);
      this.loop = this.readResults();
      void this.loop.catch(() =>
        this.failPending("Redis result reader failed; preserve operation identities")
      );
    })();
    await this.starting;
  }
  /** Creates this client's group with its consumer, so that the group is never seen without one. */
  private async createGroup(): Promise<void>
  {
    try
    {
      // From the end: a result written before this client started answers a request of another client, and a
      // group started at the beginning would read the whole retained stream for nothing.
      await this.client.xGroupCreate(this.streams.results, this.configuration.resultGroup, "$", {
        MKSTREAM: true,
      });
    }
    catch (error)
    {
      if (!(error instanceof Error) || !error.message.startsWith("BUSYGROUP ")) throw error;
    }
    await this.client.xGroupCreateConsumer(
      this.streams.results,
      this.configuration.resultGroup,
      this.consumer,
    );
  }
  /**
   * Removes the result groups of instances that ended without closing their client: Redis would otherwise keep each
   * one, with its pending results, forever. A group with no consumer is left alone, since its age is unknown.
   */
  private async removeStaleGroups(): Promise<void>
  {
    for (const group of await this.client.xInfoGroups(this.streams.results))
    {
      if (group.name === this.configuration.resultGroup || group.consumers === 0) continue;
      const consumers = await this.client.xInfoConsumers(this.streams.results, group.name);
      if (consumers.length && consumers.every(consumer => consumer.idle > this.staleGroupMs))
      {
        await this.client.xGroupDestroy(this.streams.results, group.name).catch(() => undefined);
      }
    }
  }
  async request(input: GatewayRemoteRequest): Promise<GatewayRemoteResponse>
  {
    const request = GatewayRemoteRequestSchema.parse(input);
    if (request.workspaceId !== this.scope.workspaceId || request.accountId !== this.scope.accountId)
    {
      throw new Error("Redis request scope mismatch");
    }
    await this.start();
    if (!this.client.isReady || this.controller.signal.aborted)
    {
      throw new GatewayRemoteRequestError(request, "Redis gateway client is unavailable");
    }
    if (this.pending.size >= 256 || this.pending.has(request.requestId))
    {
      throw new Error("Redis request capacity or request identity conflict");
    }
    return new Promise<GatewayRemoteResponse>((resolve, reject) =>
    {
      const timer = setTimeout(() =>
      {
        this.pending.delete(request.requestId);
        reject(
          new GatewayRemoteRequestError(
            request,
            "Redis gateway request timed out; inspect its original operation key",
          ),
        );
      }, this.timeoutMs);
      this.pending.set(request.requestId, { request, resolve, reject, timer });
      void this.publish(request).catch(() =>
        this.rejectRequest(request.requestId, "Redis request publication failed; acceptance is unconfirmed")
      );
    });
  }
  private async publish(request: GatewayRemoteRequest): Promise<void>
  {
    const commands = this.client.withAbortSignal(
      AbortSignal.any([this.controller.signal, AbortSignal.timeout(Math.min(this.timeoutMs, 10000))]),
    );
    await commands.xAdd(this.streams.commands, "*", { payload: JSON.stringify(request) });
    const persisted = z.tuple([z.number(), z.number()]).parse(
      await commands.sendCommand(["WAITAOF", "1", "0", "5000"]),
    );
    if (persisted[0] !== 1) throw new Error("Redis request was not confirmed in local AOF");
  }
  private async readResults(): Promise<void>
  {
    while (!this.controller.signal.aborted)
    {
      try
      {
        await this.readResultsInGroup();
        return;
      }
      catch (error)
      {
        // Another instance took this group for an abandoned one, after a pause longer than its limit. The results
        // written meanwhile are gone, so what is pending fails and keeps its operation key for a lookup.
        if (
          !(error instanceof Error) || !error.message.startsWith("NOGROUP ") || this.controller.signal.aborted
        )
        {
          throw error;
        }
        this.failPending("Redis result group was removed; preserve operation identities");
        await this.createGroup();
      }
    }
  }
  private async readResultsInGroup(): Promise<void>
  {
    let cursor = "0-0";
    while (!this.controller.signal.aborted)
    {
      const commands = this.client.withAbortSignal(this.controller.signal);
      const claimed = await commands.xAutoClaim(
        this.streams.results,
        this.configuration.resultGroup,
        this.consumer,
        30000,
        cursor,
        { COUNT: 32 },
      );
      cursor = claimed.nextId;
      if (claimed.deletedMessages.length) throw new Error("Pending result payloads were deleted");
      const fresh = claimed.messages.length
        ? null
        : await commands.xReadGroup(this.configuration.resultGroup, this.consumer, [{
          key: this.streams.results,
          id: ">",
        }], { COUNT: 32 });
      const records = claimed.messages.length
        ? claimed.messages
        : fresh?.flatMap(stream => stream.messages) ?? [];
      for (const record of records)
      {
        const payload = parseJson(record.message["payload"] ?? "");
        const event = readResult(payload);
        if (event === null)
        {
          // Left pending, the record would come back and stop every later result of the account.
          this.rejectUnreadable(payload);
          await commands.xAck(this.streams.results, this.configuration.resultGroup, record.id);
          continue;
        }
        if (event.workspaceid !== this.scope.workspaceId || event.accountid !== this.scope.accountId)
        {
          throw new Error("Redis result scope mismatch");
        }
        const requestId = "requestId" in event.data ? event.data.requestId : null;
        const pending = requestId ? this.pending.get(requestId) : undefined;
        if (pending)
        {
          if (event.type === "com.digows.whatsapp.query.result.v1")
          {
            if (event.data.response) this.complete(pending, event.data.response);
            else this.rejectRequest(pending.request.requestId, `Gateway query failed: ${event.data.failure}`);
          }
          else if (event.type === "com.digows.whatsapp.command.updated.v1")
          {
            if (event.data.response) this.complete(pending, event.data.response);
            else if (event.data.state === "FAILED")
            {
              this.reject(pending, commandFailure(pending.request, event.data));
            }
          }
          else if (
            event.type === "com.digows.whatsapp.ingress.receipt.v1" && event.data.status === "REJECTED"
          )
          {
            this.rejectRequest(pending.request.requestId, `Gateway intake rejected: ${event.data.failure}`);
          }
        }
        await commands.xAck(this.streams.results, this.configuration.resultGroup, record.id);
      }
      if (!records.length) await delay(25, undefined, { signal: this.controller.signal });
    }
  }
  private complete(pending: PendingResponse, response: GatewayRemoteResponse): void
  {
    assertCorrelation(pending.request, response);
    clearTimeout(pending.timer);
    this.pending.delete(pending.request.requestId);
    pending.resolve(response);
  }
  private rejectUnreadable(payload: unknown): void
  {
    const unreadable = UnreadableResultSchema.safeParse(payload);
    if (!unreadable.success) return;
    const { requestId, failure } = unreadable.data.data;
    this.rejectRequest(
      requestId,
      `Gateway result is not readable by this client${
        failure === null ? "" : ` (failure ${failure})`
      }; inspect the original operation key before retrying`,
    );
  }
  private rejectRequest(requestId: string, message: string): void
  {
    const pending = this.pending.get(requestId);
    if (pending) this.reject(pending, new GatewayRemoteRequestError(pending.request, message));
  }
  private reject(pending: PendingResponse, error: GatewayRemoteRequestError): void
  {
    clearTimeout(pending.timer);
    this.pending.delete(pending.request.requestId);
    pending.reject(error);
  }
  private failPending(message: string): void
  {
    for (const requestId of this.pending.keys()) this.rejectRequest(requestId, message);
  }
  async close(): Promise<void>
  {
    this.controller.abort();
    this.failPending("Redis gateway client closed; preserve operation identities");
    await this.starting?.catch(() => undefined);
    await this.loop?.catch(() => undefined);
    if (this.client.isReady)
    {
      // The group is this instance's own: left behind, Redis would keep it, and its pending results, forever.
      await this.client.xGroupDestroy(this.streams.results, this.configuration.resultGroup).catch(() =>
        undefined
      );
    }
    if (this.client.isOpen) await this.client.close();
  }
}
function parseJson(text: string): unknown
{
  try
  {
    return JSON.parse(text);
  }
  catch
  {
    return null;
  }
}
function readResult(payload: unknown): GatewayCloudEvent | GatewayQueryCloudEvent | null
{
  const query = GatewayQueryCloudEventSchema.safeParse(payload);
  if (query.success) return query.data;
  const event = GatewayCloudEventSchema.safeParse(payload);
  return event.success ? event.data : null;
}
/** Where an event failed to read. Never the value found there: it can be a name, a number or a message. */
export interface GatewayUnreadableEventIssue
{
  /** The field, as in `data.message.content.0.type`; empty for the whole event. */
  readonly path: string;
  readonly code: string;
}
/** An event this package cannot read, usually from a newer gateway. It carries no content and is safe to log. */
export interface GatewayUnreadableEvent extends AccountScope
{
  readonly recordId: string;
  /** Null when the event has no readable type. */
  readonly eventType: string | null;
  readonly issues: readonly GatewayUnreadableEventIssue[];
}
const EventTypeSchema = z.looseObject({
  type: z.string().regex(/^com\.digows\.whatsapp(\.[a-z]{1,32}){1,4}\.v[0-9]{1,3}$/),
});
export interface GatewayRedisEventsConfiguration extends AccountScope
{
  readonly url: string;
  readonly prefix?: string;
  readonly group: string;
  readonly reclaimIdleMs?: number;
  /**
   * Told of each event that cannot be read, just before it is acknowledged and skipped. Without it, or when it
   * throws, the same fields go to `console.warn`.
   */
  readonly onUnreadable?: (event: GatewayUnreadableEvent) => void;
}
/** Application-side event intake. The receiver must finish its handler before fulfillment/ACK. */
export class GatewayRedisEvents
{
  private readonly client;
  private readonly stream: string;
  private readonly scope: AccountScope;
  private readonly consumer = randomUUID();
  private readonly controller = new AbortController();
  private started: Promise<void> | undefined;
  private running: Promise<boolean> | undefined;
  private cursor = "0-0";
  constructor(private readonly configuration: GatewayRedisEventsConfiguration)
  {
    this.scope = AccountScopeSchema.parse({
      workspaceId: configuration.workspaceId,
      accountId: configuration.accountId,
    });
    this.stream = gatewayStreamNames(configuration.prefix ?? "gateway:v1", this.scope).events;
    z.string().min(1).max(128).parse(configuration.group);
    z.number().int().positive().max(300000).parse(configuration.reclaimIdleMs ?? 30000);
    this.client = createClient({
      url: configuration.url,
      disableOfflineQueue: true,
      socket: { reconnectStrategy: false, connectTimeout: 5000 },
    });
    this.client.on("error", () => undefined);
  }
  async start(): Promise<void>
  {
    if (this.controller.signal.aborted) throw new Error("Redis events are closed");
    this.started ??= (async () =>
    {
      await this.client.connect();
      try
      {
        await this.client.xGroupCreate(this.stream, this.configuration.group, "0-0", { MKSTREAM: true });
      }
      catch (error)
      {
        if (!(error instanceof Error) || !error.message.startsWith("BUSYGROUP ")) throw error;
      }
    })();
    await this.started;
  }
  async consumeOnce(handler: (event: GatewayCloudEvent) => Promise<void>): Promise<boolean>
  {
    if (this.running) throw new Error("An event consumption is already active");
    this.running = this.consume(handler);
    try
    {
      return await this.running;
    }
    finally
    {
      this.running = undefined;
    }
  }
  private async consume(handler: (event: GatewayCloudEvent) => Promise<void>): Promise<boolean>
  {
    await this.start();
    const commands = this.client.withAbortSignal(this.controller.signal);
    const claimed = await commands.xAutoClaim(
      this.stream,
      this.configuration.group,
      this.consumer,
      this.configuration.reclaimIdleMs ?? 30000,
      this.cursor,
      { COUNT: 1 },
    );
    this.cursor = claimed.nextId;
    if (claimed.deletedMessages.length) throw new Error("Pending event bodies were deleted");
    const fresh = claimed.messages.length
      ? null
      : await commands.xReadGroup(this.configuration.group, this.consumer, [{ key: this.stream, id: ">" }], {
        COUNT: 1,
      });
    const record = claimed.messages[0] ?? fresh?.[0]?.messages[0];
    if (!record) return false;
    const payload = parseJson(record.message["payload"] ?? "");
    const parsed = GatewayCloudEventSchema.safeParse(payload);
    if (!parsed.success)
    {
      // Left pending, the record would come back and stop every later event of the account.
      this.reportUnreadable({
        ...this.scope,
        recordId: record.id,
        eventType: EventTypeSchema.safeParse(payload).data?.type ?? null,
        issues: parsed.error.issues.map(issue => ({
          path: issue.path.map(String).join("."),
          code: issue.code,
        })),
      });
      await commands.xAck(this.stream, this.configuration.group, record.id);
      return true;
    }
    const event = parsed.data;
    if (event.workspaceid !== this.scope.workspaceId || event.accountid !== this.scope.accountId)
    {
      throw new Error("Redis event scope mismatch");
    }
    await handler(event);
    await commands.xAck(this.stream, this.configuration.group, record.id);
    return true;
  }
  private reportUnreadable(event: GatewayUnreadableEvent): void
  {
    if (this.configuration.onUnreadable)
    {
      try
      {
        this.configuration.onUnreadable(event);
        return;
      }
      catch
      {
        // The event is still reported below.
      }
    }
    console.warn("WhatsApp gateway event skipped: this client cannot read it", JSON.stringify(event));
  }
  async close(): Promise<void>
  {
    this.controller.abort();
    await this.started?.catch(() => undefined);
    await this.running?.catch(() => undefined);
    if (this.client.isOpen) await this.client.close();
  }
}
