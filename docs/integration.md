# Integrate the WhatsApp gateway with your application

HTTP, signed webhooks, Redis Streams, the embedded fleet, Chat SDK and Mastra, the consumer packages and media.
To connect a personal agent such as Muse, Grok Bot or a dot, use the [ready prompts](../prompts/README.md).

## Built for agent integrations

Connect your agent application to WhatsApp through one technical boundary. The gateway owns
account sessions, native message identity, send pacing and media normalization. Your application
supplies the agent, model and conversation policy.

- **Stable send identity:** retain an operation key across agent jobs and caller retries; ambiguous
  sends remain `UNKNOWN` instead of becoming automatic duplicate replies.
- **Typing while processing:** incoming direct text can start a finite heartbeat without an Agent
  signal. Its TTL bounds the wait even when the agent never produces a reply.
- **Rich interactions:** preserve button/list selection IDs, quote targets and media metadata so
  an agent can act on structured input rather than reconstructing it from display text.
- **Media on demand:** fetch attachment bytes only when the agent application requests them.
- **Account isolation:** keep workspace/account scope separate from the WhatsApp chat and sender.

The gateway does not bundle a model runtime. Use the application-side Chat SDK Adapter with Mastra
or another agent framework; the gateway runtime has no framework dependency.

## Compose HTTP

Create workspace-specific command ingress alongside the gateway, then enable the HTTP listener.
The token must come from a private configuration source; the example does not create a credential.

```ts
import {
  GatewayCommandIngress,
  GatewayHttpTransport,
  GatewayPrincipal,
  SqlCommandInbox,
  SqlFleetStore,
} from "@digows/whatsapp-gateway-runtime";

const commands = new GatewayCommandIngress(new SqlCommandInbox(store));
const principal = new GatewayPrincipal("agent-application", [{
  workspaceId: store.workspaceId,
  accountIds: [account.accountId],
}]);
const http = new GatewayHttpTransport(
  { enabled: true, host: "127.0.0.1", port: 8080 },
  [{ store, commands, gateway, fleet: new SqlFleetStore(store) }],
  [{ token: process.env["GATEWAY_HTTP_TOKEN"]!, principal }],
);
await http.start();
```

`/docs` provides local interactive OpenAPI. `POST /v1/commands` returns 202 after durable SQL
intake; poll the account-scoped command endpoint for the outcome. A `GatewayFleetParticipant` automatically drives
`GatewayCommandWorker.runOne(lease)` on the exclusive account owner. HTTP intake can run on a
separate PostgreSQL instance of the gateway without a local socket. An accepted command can remain
queued until an owner executes it. Selecting `{ enabled: false }` opens no HTTP listener.
HTTP and Redis expose the same scoped query and private media-upload contracts.

## Deliver signed webhooks

Configure each trusted receiver against its account before events are created, then drive the dispatcher
loop independently of HTTP. The destination secret comes from private operator configuration.

```ts
import { GatewayWebhookDispatcher, SqlWebhookOutbox } from "@digows/whatsapp-gateway-runtime";

const outbox = new SqlWebhookOutbox(store);
await outbox.configure({
  workspaceId: store.workspaceId,
  accountId: account.accountId,
  id: destinationId,
  url: receiverUrl,
  secret: webhookSecret,
  enabled: true,
});
const dispatcher = new GatewayWebhookDispatcher(outbox, { enabled: true });
await dispatcher.runOnce(); // The embedder repeats this; a call processes at most one attempt.
```

Receivers verify the raw body with `verifyGatewayWebhook` from the contracts package, validate the
CloudEvent and configured workspace/account, then deduplicate its ID. Delivery is at least once.
Retries preserve the exact event bytes. The [owning use case](../docs/use-cases/gateway-core.md) defines
header/transcript details and timeout/backoff/attempt/expiry/retention defaults. Success work retention
is zero by default; source event/message history and send-idempotency are preserved. A disabled
dispatcher opens no request. Shutdown aborts active requests and leaves retryable work.

## Use Redis Streams independently

Redis mode requires Redis 8.2 or later within 8.x, with AOF and `noeviction`. The qualification
matrix exercises Redis 8.2.10 and 8.10.2 on both native platforms. HTTP can be disabled. The embedder supplies
trusted account principals and drives consume/publication/retention separately from the session owner.

```ts
import { GatewayRedisTransport, SqlRedisStreamStore } from "@digows/whatsapp-gateway-runtime";

const redis = new GatewayRedisTransport(
  new SqlRedisStreamStore(store),
  { enabled: true, url: redisUrl, prefix: "gateway:v1" },
  [{ accountId: account.accountId, principal }],
);
await redis.start();
await redis.consumeOnce();
await redis.publishOnce();
```

`gatewayStreamNames(prefix, scope)` from contracts computes per-account command/result/event keys.
XADD a single `payload` field containing the same versioned command used by HTTP. Use account-specific
Redis ACL keys; never derive a producer identity from command fields. A binding with `accountId: "*"`
serves every account of its workspace, including accounts registered at runtime, and needs a
principal with a workspace-wide grant; it looks for new accounts every `accountRefreshMs`. `/asyncapi.json` describes the
actual bindings and the common payloads. Runtime ACL permissions include INFO, XGROUP CREATE,
XAUTOCLAIM, XREADGROUP, XACK, XADD, WAITAOF, XTRIM and TIME (plus connection handshake).

ACK follows durable SQL intake/receipt. Publications can duplicate stable CloudEvent IDs on recovery;
consumers deduplicate. Results distinguish intake from terminal command evaluation and native delivery.
Age-based `trimOnce()` uses `ACKED`, preserving pending/unread entries. A new binding starts with future
SQL events; retained Redis history can be replayed with another group. The same stream also accepts
scoped queries and bounded private media uploads. Query/upload replies are confirmed in local AOF
before ACK; they may be re-evaluated on replay and carry no SQL account sequence. Media bytes never
enter SQL history or webhook outboxes.

## Run a fleet participant

Create accounts through the scoped store, record desired state and start one participant per configured
workspace. Reuse the same gateway instance in the HTTP workspace above.

```ts
import { GatewayFleetParticipant, SqlFleetStore } from "@digows/whatsapp-gateway-runtime";

const participant = new GatewayFleetParticipant(new SqlFleetStore(store), gateway, { capacity: 100 });
await participant.setDesired(principal, {
  apiVersion: "1",
  workspaceId: store.workspaceId,
  accountId: account.accountId,
  expectedRevision: 0,
  enabled: true,
});
await participant.start();
// On shutdown: begin participant.close() before awaiting HTTP drain; close storage last.
```

Desired state is also available through the scoped HTTP `/desired` GET/PUT endpoint. Read its revision
before a new decision; recording intent is asynchronous. A new enabled revision authorizes a restart
or fresh pairing attempt. Interrupted unpaired attempts need a new revision; paired sessions can
recover from saved credentials. PostgreSQL peers keep healthy assignments, place remaining accounts
within per-workspace capacity and obey actual exclusive account locks during handoff. SQLite runs
one local participant per owned workspace file. See the [owning use case](../docs/use-cases/gateway-core.md) for exact recovery limits.

## Compose the core

Packages export compiled JavaScript and declarations after `pnpm build`; workspace tests select the
explicit `development` source condition. Packing with pnpm 12.9.1 applies `publishConfig.exports`:
the distributed `development` condition resolves to the same compiled JavaScript as `default`,
including the Mastra example. Source manifests retain their workspace paths; consumer archives
contain only compiled package files. This example provisions an account without opening a
WhatsApp connection:

```ts
import { randomUUID } from "node:crypto";
import { BaileysConnection, Gateway, migrateGatewayStorage, openGatewayStorage } from "@digows/whatsapp-gateway-runtime";

const workspaceId = randomUUID();
const configuration = {
  engine: "sqlite", filename: `./${workspaceId}.sqlite`, workspaceId, mode: "local",
} as const;
// Explicit setup step; PostgreSQL migrations require an administrative connection.
await migrateGatewayStorage(configuration);
const storage = await openGatewayStorage(configuration);

// Use the same selected workspace from your application's authenticated context.
const store = storage.workspace(workspaceId);
const gateway = new Gateway(store, (_account, lease) => new BaileysConnection(store, lease));

try
{
  const account = await store.createAccount();
  console.log(account.accountId, account.state);
}
finally
{
  await gateway.close();
  await storage.close();
}
```

Retain the workspace/account IDs in your application. Explicit `gateway.start(accountId)` begins
connection or pairing; inspect `store.account(accountId)` for state and the private QR PNG data URL.
Starting returns before the session necessarily becomes `CONNECTED`. `gateway.restore()` makes a
single pass over saved paired accounts. Close the gateway before closing its storage. A SQLite storage instance rejects another workspace
even when constructed through a scoped store directly; PostgreSQL exposes multiple RLS-scoped stores.
For PostgreSQL, select `{ engine: "postgresql", url, mode: "cluster" }` with the restricted runtime URL.
Use the embedded participant above for automatic placement and recovery; the core can also be driven manually.

For outbound operations, use the [portable schemas](../packages/contracts/src/index.ts) and retain the
caller-owned `idempotencyKey`. Retry/status lookup must use the same workspace, account and key.
A changed payload under the same key is a conflict. An `UNKNOWN` outcome must be inspected through
`gateway.operation(accountId, key)`; it must not trigger a fresh automatic send. Database ownership
cannot fence an effect already dispatched to WhatsApp.

Before dispatch, retain `await outboundMessageDigest(message)` from
`@digows/whatsapp-gateway-contracts` for the exact validated portable outbound message.
When reconciling, compare that digest with `OperationResult.digest` as well as the workspace,
account and original key. A different digest describes a different payload; it does not confirm
your intended effect. This check reads the operation and requires no second send. The helper
uses the gateway's existing fingerprint algorithm, including nested key ordering and array order.
The digest is a payload binding, not authentication or proof of delivery.

Use `gateway.lookupContactAddress(accountId, address)` to resolve a phone address. A `REGISTERED`
result contains `resolvedAddress`; retain that native address in durable send jobs. Explicit
negatives remain distinct from incomplete responses, timeout, unavailable sessions and unsupported
identities. Lookup does not send a message. Operation results carry workspace/account, and UUID
case aliases normalize to the same account identity in the core, locks, SQL and SDK context.

The [Chat SDK Adapter](../packages/chat-adapter/src/index.ts) exposes `postWithKey()` and
`executeWithKey()` for caller-owned identity. A new ordinary `postMessage()` call allocates a new key.

## Chat SDK and Mastra interoperability

The Adapter targets **Chat SDK 4.45.0**. The integration tests use **Mastra core 1.86.0**. The
[generic Mastra composition](../packages/chat-adapter/examples/mastra.ts) uses native Agent channels,
with the gateway Adapter configured on the consumer side. Actual integration scenarios exercise
inbound handling, model-generated replies over HTTP and Redis, history, callbacks, lazy media,
restart/deduplication with shared Chat state, conflicts and UNKNOWN. Models and WhatsApp sockets
are controlled at their outer boundaries; framework, transport and persistence are real.

Use `GatewayHttpClient` or `GatewayRedisClient` with `GatewayRemoteClient`, then construct
`WhatsAppGatewayAdapter` with the same workspace/account and the authoritative native account JID.
To serve several accounts of one workspace through one Adapter, construct it with the `workspaceId`
and an `accounts` resolver that returns each registered account's client and native JID; an account
it does not resolve is refused. Pass it to Chat or native Mastra channels. Select Chat `concurrency:"concurrent"` for the qualified
handler-completion/ACK profile. Verify signed webhooks with the configured account secret, or pass
`adapter.processGatewayEvent` to `GatewayRedisEvents.consumeOnce`. Use distinct application-owned
Redis consumer groups, keep the worker running and retain shared Chat state for restart deduplication.
Unsupported controls fail explicitly; gateway-native rich formats use `executeWithKey`.

Native framework posting is not exactly-once application replay. A measured failure after an
accepted `thread.post` can produce a second send on replay because the native method supplies no
stable caller key. The explicit-key extension covers that same failure boundary with one native
effect. Retain send intent and inspect UNKNOWN under its original key. Mastra's native channel
error handler can catch a run failure, so a successful webhook also does not prove model/run success.
These limits are documented in the [owning use case](../docs/use-cases/gateway-core.md#chat-sdk-and-mastra-integration-boundary).

## Install the consumer packages

Download the versioned archives and `SHA256SUMS` from the selected GitHub Release. For 4.7.0:

```sh
gh release download v4.7.0 --repo digows/whatsapp-gateway \
  --pattern '*.tgz' --pattern SHA256SUMS --dir ./gateway-4.7.0
cd gateway-4.7.0
shasum -a 256 -c SHA256SUMS
```

Alternatively, run `pnpm build` and pack from the matching source revision into an owned artifact
directory, or obtain the matching `gateway-consumer-packages-<commit>` CI artifact:

```sh
pnpm --dir packages/contracts pack --pack-destination /absolute/path/artifacts
pnpm --dir packages/chat-adapter pack --pack-destination /absolute/path/artifacts
node scripts/release.mjs artifacts /absolute/path/artifacts
```

Pin pnpm 12.9.1 and provide both packages as direct dependencies from the same verified release.
The Adapter requires the exact contracts version as a peer, so the consumer supplies it without
a transitive URL override or an npm publication. Keep `blockExoticSubdeps` enabled. The lockfile
records archive integrity; retain it for frozen installations. For example, after checking the
release checksums above, install the immutable versioned URLs:

```sh
pnpm add \
  https://github.com/digows/whatsapp-gateway/releases/download/v4.7.0/digows-whatsapp-gateway-contracts-4.7.0.tgz \
  https://github.com/digows/whatsapp-gateway/releases/download/v4.7.0/digows-chat-adapter-whatsapp-gateway-4.7.0.tgz \
  chat@4.45.0
```

Import the compiled Adapter from `@digows/chat-adapter-whatsapp-gateway`. Mastra consumers install their own framework version and configure native channels with the Adapter.
Use the [source example](../packages/chat-adapter/examples/mastra.ts) as consumer code.
The consumer supplies actual model credentials, Chat state and Mastra storage; the gateway owns none
of them. The installed-package test fetches both packed archives over local HTTP and installs them
with pnpm 12.9.1, `blockExoticSubdeps: true` and no overrides. Its native Mastra composition uses a
controlled model and isolated SQL/Redis/Chat-state fixtures.
Use shared durable Chat state for restart deduplication; this does not turn native fresh-key replies
or caught model failures into durable application outcomes. The integration example preserves the
replay/acknowledgement limits described above.

## Media delivery modes

The default core path reads incoming source media directly, without S3. Normalization exposes an
opaque scoped handle; the lazy attachment fetch downloads/decrypts only when requested. Reads have
byte/time limits and explicit expiry/integrity failures. Downloaded media bytes are not stored in SQL.

For optional materialization, `createMediaStorage()` accepts `mode: "s3"`, `endpoint`, `region`,
`bucket`, `forcePathStyle` and credentials. Pass its repository to both `BaileysConnection` and
`Gateway`, and destroy its client on shutdown. `mode: "direct"` creates no S3 client. Configure
`maximumMediaBytes` (default 32 MiB) and `mediaTimeoutMs` (default 60 seconds) on the gateway.
Pass matching `maximumBytes`/`timeoutMs` as the factory's second argument for S3 transfers.

`openMedia()` (runtime) and `GatewayHttpClient.openMedia()` (SDK) stream one verified media part
without holding the whole file in memory; set `mediaTemporaryDirectory` to an owned private
directory for the per-read files that direct mode removes when the stream closes.

Cloudflare R2 uses the same S3 adapter with its endpoint, region `auto` and R2 credentials; a public
bucket is not required. See the [official AWS SDK configuration example](https://developers.cloudflare.com/r2/examples/aws/aws-sdk-js-v3/).
R2 live access has not been tested. Outbound stored-media sends still require a media repository;
direct incoming access does not provide an implicit outbound upload/archive service.
