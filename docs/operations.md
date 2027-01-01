# Run and operate the WhatsApp gateway

Install from source or as a container, configure storage, migrate, read the logs and check health.
For the shortest path, see the [quick start](../README.md#quick-start).

## Get started from source

Requirements: Node.js 24 or newer and pnpm 12.9.1. Choose a local SQLite file or PostgreSQL 18.
Shared cluster storage requires PostgreSQL; each SQLite workspace file has one exclusive runtime
owner on local disk.
Incoming attachments work on demand without object storage. Select S3-compatible materialization
when shared stored-media access is needed. Permanent application archives belong to the consumer.

```sh
git clone https://github.com/digows/whatsapp-gateway.git
cd whatsapp-gateway
pnpm install --frozen-lockfile
```

Build the compiled CLI and packages, then prepare a private configuration based on
[config/operator.example.json](../config/operator.example.json). Replace the example IDs/token and choose
a writable local SQLite directory. The template uses `/data/workspaces` for the container; change it
for a source checkout. Files are named `<canonical-workspace-id>.sqlite`; accounts do not create
separate files. Its account starts disabled, so setup does not initiate pairing.

```sh
pnpm build
node runtime/dist/cli.js --help
node runtime/dist/cli.js migrate --config /absolute/path/gateway.json
node runtime/dist/cli.js verify-storage --config /absolute/path/gateway.json
node runtime/dist/cli.js serve --config /absolute/path/gateway.json
```

`GATEWAY_CONFIG` can supply the explicit JSON path. `pnpm start --config ...` and
`pnpm migrate --config ...` invoke the same compiled CLI. Configuration is strict; unknown fields,
invalid grants and unsupported backends fail. The CLI does not load `.env` or old authentication
directories. Keep configuration private: it may contain tokens, database URLs and object-store keys.

To keep those out of the file, write any text value as `{"env": "NAME"}` and the CLI reads it from that environment
variable, for example `"httpToken": {"env": "GATEWAY_HTTP_TOKEN"}`. A missing or empty variable stops the CLI with
`CONFIG_ENV_MISSING` and the variable's name.

Migrations are explicit and versioned under [runtime/migrations](../runtime/migrations), including
[gateway-observed history](../runtime/migrations/008_message_history.sql) and its
[SQLite counterpart](../runtime/migrations/sqlite/007_message_history.sql), followed by schema 9
[workspace file binding](../runtime/migrations/sqlite/008_workspace_binding.sql) and the
[PostgreSQL version marker](../runtime/migrations/009_workspace_storage.sql), and schema 10
[account registration](../runtime/migrations/010_account_registration.sql) with its
[SQLite counterpart](../runtime/migrations/sqlite/009_account_registration.sql), and schema 11
[daily limit refusal](../runtime/migrations/011_daily_limit_refusal.sql) with its
[SQLite counterpart](../runtime/migrations/sqlite/010_daily_limit_refusal.sql). Apply them once with an
administrative configuration, then serve with a restricted runtime configuration. Startup verifies
the schema without migrating. `migrate-down` returns the storage to the previous schema before going back to 4.5; see
[the 4.6.0 notes](../docs/releases/4.6.0.md). Backend selection does not convert legacy data or copy it between engines;
with the gateway stopped, `import-sqlite --config <operator.json> --source <workspace.sqlite>` copies one workspace
file into PostgreSQL and `export-sqlite --config <operator.json> --workspace <id> --destination <workspace.sqlite>`
copies it back into a new file. Both check every table's row count and every key row's sha256 before committing, and
the export refuses while a gateway still owns an account of the workspace. Keep the source stopped while the copy is
in use: both hold the same WhatsApp credentials. See
[the use case](../docs/use-cases/gateway-core.md#copying-a-workspace-between-sqlite-and-postgresql).

The operator SQLite configuration now requires `storage.directory`; the old global `storage.filename`
configuration is rejected. The CLI migrates/verifies every configured workspace file. PostgreSQL
still uses one shared connection pool with workspace RLS. Each versioned migration commits within its selected file. An upgrade spanning versions or files
is not one transaction: completed earlier steps may remain, and a failed command can be rerun
after correcting its cause.

This does not split, move or import data from the published single-file layout. Keep existing files
and backups while planning explicit placement. The low-level storage API can explicitly upgrade a
legacy file only when every tenant row belongs to its selected workspace; mixed-workspace files
are rejected before schema changes. It never chooses a workspace from existing data. No automatic
legacy splitter or backend converter is supplied.

For PostgreSQL, give a separate runtime role `USAGE` on schema `gateway` and `SELECT`, `INSERT`,
`UPDATE`, `DELETE` on its tables. It must have neither superuser privileges nor `BYPASSRLS`.
The tables live in schema `gateway` unless `storage.schema` names another one, a lowercase identifier of at most 63
characters such as `"schema": "whatsapp_gateway"`. Set the same value in the administrative and runtime
configurations: `migrate` creates that schema, and the runtime role needs `USAGE` on it instead. Without the setting
every statement is exactly as before. The setting does not move existing tables; `gateway.workspace_id` is the
row-level security setting, not a schema, and keeps its name.
All tenant tables have forced RLS. SQLite provides local application isolation, not RLS equivalence.
The HTTP transport authenticates configured bearer credentials and checks workspace/account grants.
In-process embedders establish their own trusted workspace context.

## Standalone operation and logs

The CLI opens each configured workspace's SQLite file (or the shared PostgreSQL storage),
provisions configured accounts, preserves durable desired state and runs fleet, command,
Redis and webhook loops. An omitted account `enabled` leaves its recorded intent unchanged; an
explicit value updates it only when different. To authorize a fresh pairing attempt, use a new CAS
revision through `/desired`; restarting the process does not manufacture new pairing intent.
Read QR/account state through the authenticated scoped API. An account can also be registered at
runtime with `PUT /v1/accounts/{workspaceId}/{accountId}` and an `expectedAddress`, the number in
digits; it then pairs only with that number, by QR or by the pairing code its state publishes, and
pairing another number logs it out. A Brazilian mobile pairs with or without its ninth digit. Enable it through `/desired` as above.
Once it is off, `DELETE` on the same address unlinks its device from WhatsApp and erases its data, Redis streams
and stored media; see [the 4.7.0 notes](../docs/releases/4.7.0.md). Raise
`gateway.pairingTimeoutMs` (default 30000) to leave time for typing a pairing code. The default
direct media mode needs no object store. Optional S3-compatible configuration uses the same limits as the core.

`GET /health/live` reports that HTTP is listening. `GET /health/ready` reports running state plus the
latest SQL/Redis probes, and becomes unavailable during startup/drain. It does not assert that every
WhatsApp account is connected. An embedded HTTP transport without readiness hooks returns 503.
Redis-only mode (`http.enabled:false`) opens no HTTP port and reports startup through JSON logs.
The example binds the container interface; for a source process, use `127.0.0.1` unless a controlled
listener is intended. Provide TLS at your deployment boundary when exposing authenticated HTTP.
Interactive documentation is at `/docs`; schemas are at `/openapi.json` and `/asyncapi.json`.

Logs are JSON with `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent` thresholds. For example:

```json
{"logging":{"level":"info","components":{"baileys":"trace","sessions":"debug","http":"debug"}}}
```

Available component overrides are `runtime`, `sessions`, `baileys`, `http`, `redis`, `webhooks` and
`fleet`. Session logs include scope/generation and state changes; HTTP logs include request identity,
route, status and duration. Protocol logs keep classified signals or hashes and safe error codes,
without raw protocol objects, message bodies, QR/authentication material or credentials. A stream
error WhatsApp sends to close the connection is logged as `stream errored out` with `streamError`:
the reason element's name, its `class` and `type` and the stream code, such as `conflict`,
`device_removed` and `401`, each kept only when it is a short protocol name. Contacts' status updates
are acknowledged to WhatsApp and dropped; `acknowledgedStatuses` in `socket_disconnected` counts those
of the connection that ended. Intentional socket shutdown is logged at debug
level without an error stack. The libsignal dependency is patched (`patches/`) so it never writes a
Signal session, with its keys, to the console.

## Run the container

Build from the reviewed source; the Dockerfile pins Node.js 24.18.0 and runs as UID 1000. Publication
requires native checks and container qualification on **linux/amd64** and **linux/arm64**, followed
by a verified multi-platform index. The release records the measured platforms and immutable digest.
The image contains the runtime and contracts, without Chat SDK or Mastra dependencies.

```sh
GATEWAY_IMAGE=ghcr.io/digows/whatsapp-gateway:4.7.0
docker pull "$GATEWAY_IMAGE"
docker volume create whatsapp-gateway-data
# gateway.json must be readable by container UID 1000 and use directory /data/workspaces.
docker run --rm --mount type=volume,src=whatsapp-gateway-data,dst=/data \
  --mount type=bind,src=/absolute/path/gateway.json,dst=/run/secrets/gateway.json,readonly \
  "$GATEWAY_IMAGE" migrate
docker run --name whatsapp-gateway --stop-timeout 90 -p 127.0.0.1:8080:8080 \
  --mount type=volume,src=whatsapp-gateway-data,dst=/data \
  --mount type=bind,src=/absolute/path/gateway.json,dst=/run/secrets/gateway.json,readonly \
  "$GATEWAY_IMAGE" serve
docker stop whatsapp-gateway
```

For a local source build, select its own image tag and use that value with the same migrate/serve
commands above:

```sh
GATEWAY_IMAGE=whatsapp-gateway:local
docker buildx build --platform linux/arm64 --load --tag "$GATEWAY_IMAGE" \
  --build-arg GATEWAY_VERSION="$(node scripts/release.mjs check)" \
  --build-arg GATEWAY_REVISION="$(git rev-parse HEAD)" .
```

Bind paths belong to the Docker daemon host when using a remote context. Keep configuration outside
the build context; the build allowlist excludes `.env`, saved auth, tests and private operator files.
For PostgreSQL, replace the SQLite storage configuration with the qualified PostgreSQL URL/mode;
use separate administrative migration and restricted runtime configuration files. HTTP/media/native
work has bounded waits, so allow drain time rather than relying on Docker's default ten seconds.
SIGINT/SIGTERM stop admission and new account starts, drain work, release leases and close storage.

The [qualification script](../scripts/qualify-container.py) creates isolated labeled containers and a
volume, checks two private workspace files and their accounts, migration/verification/startup/readiness,
durable intake, SIGTERM and restart, then removes only
its resources. Set `TMPDIR` to an owned disposable directory and pass a locally available image.
It uses no external network or real WhatsApp session. The
[workflow](../.github/workflows/qualify-and-publish.yml) runs configured checks and archives consumer
tarballs and `SHA256SUMS`. Manual publication requires the exact reviewed main SHA and publishes
its immutable SHA image. Annotated release tags additionally publish versioned images and a stable
GitHub Release after all configured checks and the container smoke pass. A workflow definition
alone is not proof of publication.
