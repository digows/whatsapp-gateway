import {
  type Account,
  type AccountRegistrationRequest,
  AccountRegistrationRequestSchema,
  type AccountRemovalResult,
  AccountRemovalResultSchema,
  type AccountScope,
  AccountScopeSchema,
  type ContactRegistration,
  type DesiredAccount,
  type DesiredAccountRequest,
  DesiredAccountRequestSchema,
  DesiredAccountSchema,
  GatewayAccountResultSchema,
  type GatewayCommandResponse,
  type GatewayCommandResult,
  GatewayCommandResultSchema,
  GatewayCommandSchema,
  type GatewayGroupEntry,
  type GatewayHistoryPage,
  type GatewayHistoryRequest,
  type GatewayHttpError,
  GatewayHttpErrorSchema,
  type GatewayMediaUploadResult,
  GatewayMediaUploadResultSchema,
  GatewayMediaUploadSchema,
  type GatewayObservedMessage,
  type GatewayOperations,
  type GatewayQuery,
  type GatewayQueryResponse,
  GatewayQueryResponseSchema,
  GatewayQuerySchema,
  type MediaReference,
  type OperationResult,
  type OutboundMessage,
} from "@digows/whatsapp-gateway-contracts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
export const GatewayRemoteRequestSchema = z.union([
  GatewayCommandSchema,
  GatewayQuerySchema,
  GatewayMediaUploadSchema,
]);
export type GatewayRemoteRequest = z.infer<typeof GatewayRemoteRequestSchema>;
export type GatewayRemoteResponse = GatewayCommandResponse | GatewayQueryResponse | GatewayMediaUploadResult;
export interface GatewayRemoteWire
{
  request(request: GatewayRemoteRequest): Promise<GatewayRemoteResponse>;
  close(): Promise<void>;
}
/** A JSON body the HTTP client sends: a remote request, an account registration or a desired-state change. */
export type GatewayHttpBody = GatewayRemoteRequest | AccountRegistrationRequest | DesiredAccountRequest;
/** A gateway HTTP response that was not successful; `status` tells a conflict (409) from other failures. */
export class GatewayHttpStatusError extends Error
{
  /** `code` is the gateway's own reason; it is absent when the answer does not carry one that this version knows. */
  constructor(readonly status: number, readonly code?: GatewayHttpError["code"])
  {
    super(`Gateway HTTP status ${status}`);
    this.name = "GatewayHttpStatusError";
  }
}
export class GatewayRemoteRequestError extends Error
{
  constructor(readonly request: GatewayRemoteRequest, message: string)
  {
    super(message);
    this.name = "GatewayRemoteRequestError";
  }
}
/**
 * The account's daily limit refused the send and nothing was sent. The same message, with the same operation key, can
 * be sent from `retryAt` on. A gateway before 4.6 reports the limit as any other failed command.
 */
export class GatewayDailyLimitError extends GatewayRemoteRequestError
{
  constructor(request: GatewayRemoteRequest, readonly retryAt: string)
  {
    super(request, "Gateway daily send limit reached");
    this.name = "GatewayDailyLimitError";
  }
}
/** The error a failed command rejects its request with. */
export function commandFailure(
  request: GatewayRemoteRequest,
  result: GatewayCommandResult,
): GatewayRemoteRequestError
{
  return result.retryAt === undefined
    ? new GatewayRemoteRequestError(
      request,
      "Gateway command execution failed; inspect the original operation key before retrying",
    )
    : new GatewayDailyLimitError(request, result.retryAt);
}
/** Verified media bytes streamed from the gateway; the body errors when it differs from byteSize. */
export interface GatewayOpenedMedia
{
  readonly byteSize: number;
  readonly body: ReadableStream<Uint8Array>;
}
export interface GatewayHttpClientConfiguration
{
  readonly url: string;
  readonly token: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}
export class GatewayHttpClient implements GatewayRemoteWire
{
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly controller = new AbortController();
  constructor(private readonly configuration: GatewayHttpClientConfiguration)
  {
    const url = new URL(configuration.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    {
      throw new Error("Expected a gateway HTTP origin or base URL without credentials");
    }
    this.url = url.href.replace(/\/$/u, "");
    z.string().min(32).max(1024).parse(configuration.token);
    this.timeoutMs = z.number().int().positive().max(300000).parse(configuration.timeoutMs ?? 120000);
    this.pollIntervalMs = z.number().int().positive().max(5000).parse(configuration.pollIntervalMs ?? 200);
  }
  async request(input: GatewayRemoteRequest): Promise<GatewayRemoteResponse>
  {
    const request = GatewayRemoteRequestSchema.parse(input);
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.timeoutMs)]);
    const command = GatewayCommandSchema.safeParse(request);
    const route = command.success
      ? "/v1/commands"
      : request.type === "media.upload"
      ? "/v1/media"
      : "/v1/queries";
    try
    {
      let value = await this.fetchJson(route, signal, request);
      if (!command.success)
      {
        const response = request.type === "media.upload"
          ? GatewayMediaUploadResultSchema.parse(value)
          : GatewayQueryResponseSchema.parse(value);
        assertCorrelation(request, response);
        return response;
      }
      for (;;)
      {
        const result = GatewayCommandResultSchema.parse(value);
        assertCorrelation(request, result);
        if (result.state === "FAILED")
        {
          throw commandFailure(request, result);
        }
        if (result.response)
        {
          assertCorrelation(request, result.response);
          return result.response;
        }
        await delay(this.pollIntervalMs, undefined, { signal });
        value = await this.fetchJson(
          `/v1/accounts/${request.workspaceId}/${request.accountId}/commands/${request.requestId}`,
          signal,
        );
      }
    }
    catch (error)
    {
      if (error instanceof GatewayRemoteRequestError) throw error;
      throw new GatewayRemoteRequestError(
        request,
        "Gateway request did not produce a confirmed result; preserve its identity and native operation key",
      );
    }
  }
  /**
   * Registers the account at runtime to pair only with `expectedAddress`, the number in digits.
   * A Brazilian mobile pairs with or without its ninth digit.
   * Repeating it with the same number returns the account; another number fails with a 409 status.
   */
  async registerAccount(scope: AccountScope, expectedAddress: string): Promise<Account>
  {
    const request = AccountRegistrationRequestSchema.parse({ ...scope, apiVersion: "1", expectedAddress });
    const value = await this.fetchJson(this.accountPath(request), this.timeoutSignal(), request, "PUT");
    const { apiVersion: _apiVersion, ...account } = GatewayAccountResultSchema.parse(value);
    assertScope(request, account);
    return account;
  }
  /**
   * Removes an account that is off: unlinks its device and erases its data, streams and stored media. It fails with a 409
   * status while the account is enabled, still stopping or in the gateway's configuration, and with the code
   * EVENTS_PENDING while it has events not copied to Redis yet: read the stream and repeat it. Only a returned result
   * means it was removed; after any failure it is safe to repeat, and an account the gateway does not have is NOT_LINKED.
   */
  async removeAccount(scope: AccountScope): Promise<AccountRemovalResult>
  {
    const validated = AccountScopeSchema.parse(scope);
    const removed = AccountRemovalResultSchema.parse(
      await this.fetchJson(this.accountPath(validated), this.timeoutSignal(), undefined, "DELETE"),
    );
    assertScope(validated, removed);
    return removed;
  }
  /** The account's recorded desired state and revision; a fleet store is required on the gateway. */
  async desired(scope: AccountScope): Promise<DesiredAccount>
  {
    const validated = AccountScopeSchema.parse(scope);
    const desired = DesiredAccountSchema.parse(
      await this.fetchJson(`${this.accountPath(validated)}/desired`, this.timeoutSignal()),
    );
    assertScope(validated, desired);
    return desired;
  }
  /**
   * Records a new desired revision when `expectedRevision` is the current one; a stale revision fails with a 409
   * status. Enabling authorizes a fresh pairing attempt.
   */
  async setDesired(input: DesiredAccountRequest): Promise<DesiredAccount>
  {
    const request = DesiredAccountRequestSchema.parse(input);
    const desired = DesiredAccountSchema.parse(
      await this.fetchJson(`${this.accountPath(request)}/desired`, this.timeoutSignal(), request, "PUT"),
    );
    assertScope(request, desired);
    return desired;
  }
  private accountPath(scope: AccountScope): string
  {
    return `/v1/accounts/${encodeURIComponent(scope.workspaceId)}/${encodeURIComponent(scope.accountId)}`;
  }
  private timeoutSignal(): AbortSignal
  {
    return AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.timeoutMs)]);
  }
  private async fetchJson(
    path: string,
    signal: AbortSignal,
    body?: GatewayHttpBody,
    method: "GET" | "POST" | "PUT" | "DELETE" = body ? "POST" : "GET",
  ): Promise<unknown>
  {
    const response = await fetch(this.url + path, {
      method,
      signal,
      redirect: "error",
      headers: {
        authorization: `Bearer ${this.configuration.token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok)
    {
      const failure = GatewayHttpErrorSchema.safeParse(await response.json().catch(() => undefined));
      throw new GatewayHttpStatusError(response.status, failure.data?.code);
    }
    return response.json();
  }
  /**
   * Streams one media part through the authenticated binary endpoint. The client timeout bounds only the
   * wait for the response headers; the caller's signal controls the transfer itself.
   */
  async openMedia(scope: AccountScope, sourceId: string, signal?: AbortSignal): Promise<GatewayOpenedMedia>
  {
    const validated = AccountScopeSchema.parse(scope);
    const source = z.string().min(1).max(16384).parse(sourceId);
    const headersDeadline = new AbortController();
    const timer = setTimeout(
      () => headersDeadline.abort(new Error("Gateway media headers timed out")),
      this.timeoutMs,
    );
    let response: Response;
    try
    {
      response = await fetch(
        `${this.url}/v1/accounts/${encodeURIComponent(validated.workspaceId)}/${
          encodeURIComponent(validated.accountId)
        }/media?sourceId=${encodeURIComponent(source)}`,
        {
          signal: AbortSignal.any([
            this.controller.signal,
            headersDeadline.signal,
            ...(signal === undefined ? [] : [signal]),
          ]),
          redirect: "error",
          headers: { authorization: `Bearer ${this.configuration.token}` },
        },
      );
    }
    finally
    {
      clearTimeout(timer);
    }
    if (!response.ok || !response.body)
    {
      await response.body?.cancel();
      throw new Error(`Gateway media is unavailable (HTTP status ${response.status})`);
    }
    // An absent header must not coerce to zero: a chunked response would otherwise pass as empty media.
    const declaredLength = response.headers.get("content-length");
    const expected = declaredLength === null || !/^(?:0|[1-9][0-9]*)$/u.test(declaredLength)
      ? undefined
      : Number(declaredLength);
    if (expected === undefined || !Number.isSafeInteger(expected))
    {
      await response.body.cancel();
      throw new Error("Gateway media response has no valid declared length");
    }
    let received = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller)
        {
          received += chunk.byteLength;
          if (received > expected) controller.error(new Error("Gateway media exceeded its declared length"));
          else controller.enqueue(chunk);
        },
        flush(controller)
        {
          if (received !== expected)
          {
            controller.error(new Error("Gateway media ended before its declared length"));
          }
        },
      }),
    );
    return { byteSize: expected, body };
  }
  async close(): Promise<void>
  {
    this.controller.abort();
  }
}
function assertScope(expected: AccountScope, actual: AccountScope): void
{
  if (actual.workspaceId !== expected.workspaceId || actual.accountId !== expected.accountId)
  {
    throw new Error("Gateway response scope differs from the request");
  }
}
export function assertCorrelation(
  request: GatewayRemoteRequest,
  response: AccountScope & RequestCorrelation,
): void
{
  if (
    request.workspaceId !== response.workspaceId || request.accountId !== response.accountId
    || request.requestId !== response.requestId
    || (response.type !== undefined && request.type !== response.type)
  )
  {
    throw new Error("Remote gateway response identity mismatch");
  }
}
interface RequestCorrelation
{
  readonly requestId: string;
  readonly type?: string;
}
export class GatewayRemoteClient implements GatewayOperations
{
  readonly scope: AccountScope;
  constructor(scope: AccountScope, readonly wire: GatewayRemoteWire)
  {
    this.scope = Object.freeze(AccountScopeSchema.parse(scope));
  }
  private identity(accountId = this.scope.accountId)
  {
    if (AccountScopeSchema.parse({ ...this.scope, accountId }).accountId !== this.scope.accountId)
    {
      throw new Error("Remote gateway account mismatch");
    }
    return { ...this.scope, apiVersion: "1" as const, requestId: randomUUID() };
  }
  async send(accountId: string, message: OutboundMessage): Promise<OperationResult>
  {
    const response = await this.wire.request({ ...this.identity(accountId), type: "send", message });
    if (response.type !== "send") throw new Error("Unexpected gateway send result");
    return response.result;
  }
  async presence(accountId: string, chatId: string, composing: boolean): Promise<void>
  {
    const response = await this.wire.request({
      ...this.identity(accountId),
      type: "presence",
      chatAddress: chatId,
      composing,
    });
    if (response.type !== "presence") throw new Error("Unexpected gateway presence result");
  }
  async lookupContactAddress(accountId: string, address: string): Promise<ContactRegistration>
  {
    const response = await this.wire.request({
      ...this.identity(accountId),
      type: "contact.lookup",
      address,
    });
    if (response.type !== "contact.lookup") throw new Error("Unexpected contact registration result");
    return response.result;
  }
  private async query(request: GatewayQuery): Promise<GatewayQueryResponse>
  {
    return GatewayQueryResponseSchema.parse(await this.wire.request(request));
  }
  async account(): Promise<Account>
  {
    const response = await this.query({ ...this.identity(), type: "account.get" });
    if (response.type !== "account.get") throw new Error("Unexpected account result");
    return response.result;
  }
  async groupName(accountId: string, chatAddress: string): Promise<string>
  {
    const response = await this.query({ ...this.identity(accountId), type: "group.get", chatAddress });
    if (response.type !== "group.get") throw new Error("Unexpected group result");
    return response.result.name;
  }
  /** Every group chat the account takes part in, with its current name; only its session owner answers. */
  async groups(accountId: string): Promise<readonly GatewayGroupEntry[]>
  {
    const response = await this.query({ ...this.identity(accountId), type: "group.list" });
    if (response.type !== "group.list") throw new Error("Unexpected group list result");
    return response.result.groups;
  }
  async operation(accountId: string, key: string): Promise<OperationResult>
  {
    const response = await this.query({ ...this.identity(accountId), type: "operation.get", key });
    if (response.type !== "operation.get") throw new Error("Unexpected operation result");
    return response.result;
  }
  async history(chatAddress: string, options: GatewayHistoryOptions = {}): Promise<GatewayHistoryPage>
  {
    const request = GatewayQuerySchema.parse({
      ...this.identity(),
      type: "history.page",
      chatAddress,
      ...options,
    });
    const response = await this.query(request);
    if (response.type !== "history.page") throw new Error("Unexpected history page result");
    return response.result;
  }
  async message(chatAddress: string, messageId: string): Promise<GatewayObservedMessage | null>
  {
    const response = await this.query({
      ...this.identity(),
      type: "history.message",
      chatAddress,
      messageId,
    });
    if (response.type !== "history.message") throw new Error("Unexpected history message result");
    return response.result;
  }
  async readMedia(accountId: string, sourceId: string): Promise<Uint8Array>
  {
    const response = await this.query({ ...this.identity(accountId), type: "media.read", sourceId });
    if (response.type !== "media.read") throw new Error("Unexpected media result");
    return Buffer.from(response.result.bytes, "base64");
  }
  async readStoredMedia(reference: MediaReference): Promise<Uint8Array>
  {
    const response = await this.query({ ...this.identity(), type: "media.readStored", reference });
    if (response.type !== "media.readStored") throw new Error("Unexpected stored media result");
    return Buffer.from(response.result.bytes, "base64");
  }
  async upload(bytes: Uint8Array, contentType: string, fileName?: string): Promise<MediaReference>
  {
    const response = await this.wire.request({
      ...this.identity(),
      type: "media.upload",
      contentType,
      ...(fileName ? { fileName } : {}),
      media: { encoding: "base64", bytes: Buffer.from(bytes).toString("base64"), byteSize: bytes.byteLength },
    });
    if (response.type !== "media.upload") throw new Error("Unexpected upload result");
    return response.result;
  }
  async close(): Promise<void>
  {
    await this.wire.close();
  }
}
export type GatewayHistoryOptions = Partial<Pick<GatewayHistoryRequest, "cursor" | "direction" | "limit">>;
