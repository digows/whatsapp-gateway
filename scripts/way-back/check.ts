// Moves a synthetic workspace from an old image on SQLite to a new image on PostgreSQL, and then back. It checks that
// every row and media file is copied, that no message is lost or sent twice, and that the old image opens what comes back.
// WhatsApp, the bucket and every message are invented, and everything it creates in Docker is removed at the end.
//
//   node --conditions=development --import tsx scripts/way-back/check.ts <old image> <new image>
//
// Name both images by digest. When Docker runs on another machine, TESTCONTAINERS_HOST_OVERRIDE gives its address.
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  GatewayHttpClient,
  GatewayRedisClient,
  GatewayRemoteClient,
} from "../../packages/chat-adapter/src/index.ts";
import { gatewayStreamNames } from "../../packages/contracts/src/index.ts";
// The client library's own Redis package, since the repository's root has none.
import { createClient } from "../../packages/chat-adapter/node_modules/redis/dist/index.js";
const [oldImage, newImage] = process.argv.slice(2);
if (!oldImage || !newImage) throw new Error("Usage: check.ts <old image> <new image>");
const host = process.env["TESTCONTAINERS_HOST_OVERRIDE"] ?? "127.0.0.1";
const name = `gateway-way-back-${process.pid}`;
const workspaceId = randomUUID(), accountId = randomUUID(), offAccountId = randomUUID();
const number = "5511099998888",
  token = randomBytes(24).toString("hex"),
  schema = "whatsapp_gateway",
  prefix = "gateway:v1";
const group = "120363000000000001@g.us", scope = { workspaceId, accountId };
const directory = mkdtempSync(join(tmpdir(), "way-back-"));
const run = promisify(execFile);
const docker = async (...a: string[]) => (await run("docker", a, { maxBuffer: 1 << 28 })).stdout.trim();
let failed = 0;
const say = (what: string, ok: boolean, detail: unknown = "") =>
{
  if (!ok) failed++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${what} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
  );
};
const until = async (what: string, f: () => Promise<boolean>, ms = 60000) =>
{
  const end = Date.now() + ms;
  while (true)
  {
    try
    {
      if (await f()) return;
    }
    catch
    {
      /* not yet */
    }
    if (Date.now() > end) throw new Error(`Waited too long: ${what}`);
    await delay(50);
  }
};
const pgIn = (user: string, password: string) => `postgresql://${user}:${password}@${name}-pg:5432/fixture`;
const redisIn = `redis://${name}-redis:6379`;
const secrets = {
  GATEWAY_WORKSPACE_ID: workspaceId,
  GATEWAY_HTTP_TOKEN: token,
  GATEWAY_REDIS_URL: redisIn,
  GATEWAY_POSTGRES_URL: pgIn("gateway_runtime", "runtime-fixture"),
  GATEWAY_MEDIA_ENDPOINT: `http://${name}-s3:9000`,
  GATEWAY_MEDIA_BUCKET: "fixture-bucket",
  GATEWAY_MEDIA_ACCESS_KEY_ID: "fixture",
  GATEWAY_MEDIA_SECRET_ACCESS_KEY: "fixture-secret",
};
const bucketIn = `${secrets.GATEWAY_MEDIA_ENDPOINT}/${secrets.GATEWAY_MEDIA_BUCKET}`,
  destinationId = randomUUID();
// Nothing is sent, but an enabled subscription leaves a pending delivery for every new event.
const webhooks = {
  enabled: false,
  destinations: [{
    workspaceId,
    accountId,
    id: destinationId,
    url: "https://webhook.invalid/fixture",
    secret: randomBytes(32).toString("hex"),
    enabled: true,
  }],
};
const base = (values: { token: unknown; redis: unknown }) => ({
  workspaces: [{
    workspaceId,
    accounts: [{ accountId, enabled: true }, { accountId: offAccountId, enabled: false }],
  }],
  principals: [{ id: "application", httpToken: values.token, grants: [{ workspaceId, accountIds: "*" }] }],
  http: { enabled: true, host: "0.0.0.0", port: 8080 },
  redis: {
    transport: { enabled: true, url: values.redis, prefix },
    bindings: [{ workspaceId, accountId: "*", principalId: "application" }],
    retentionMs: 0,
  },
  gateway: {
    minimumDelayMs: 0,
    maximumDelayMs: 0,
    typingDelayMs: 0,
    initialTypingDelayMs: 0,
    sendTimeoutMs: 3000,
    sendRateLimit: 100000,
    firstDayLimit: 100000,
    dailyMaximum: 100000,
  },
  logging: { level: "info", components: { baileys: "warn" } },
});
const media = {
  mode: "s3",
  endpoint: secrets.GATEWAY_MEDIA_ENDPOINT,
  region: "auto",
  bucket: secrets.GATEWAY_MEDIA_BUCKET,
  forcePathStyle: true,
  credentials: {
    accessKeyId: secrets.GATEWAY_MEDIA_ACCESS_KEY_ID,
    secretAccessKey: secrets.GATEWAY_MEDIA_SECRET_ACCESS_KEY,
  },
};
const sqlite = {
  ...base({ token, redis: redisIn }),
  media,
  webhooks,
  storage: { engine: "sqlite", mode: "local", directory: "/data/workspaces" },
};
const fromEnvironment = (variable: keyof typeof secrets) => ({ env: variable });
const postgresql = {
  ...base({ token: fromEnvironment("GATEWAY_HTTP_TOKEN"), redis: fromEnvironment("GATEWAY_REDIS_URL") }),
  media,
  webhooks,
  workspaces: [{ workspaceId, accounts: [] }],
  storage: { engine: "postgresql", mode: "cluster", schema, url: fromEnvironment("GATEWAY_POSTGRES_URL") },
};
const file = `/data/workspaces/${workspaceId}.sqlite`, back = `/data/workspaces/back/${workspaceId}.sqlite`;
async function create(
  container: string,
  image: string,
  configuration: object,
  command: string[],
  options: string[] = [],
): Promise<string>
{
  const path = join(directory, "gateway.json");
  writeFileSync(path, JSON.stringify(configuration), { mode: 0o644 });
  const environment = {
    ...secrets,
    FAKE_NUMBER: number,
    FAKE_WHATSAPP_URL: `${redisIn}/1`,
    NODE_OPTIONS: "--import=/opt/gateway/dist/hook.mjs",
  };
  await docker(
    "create",
    "--name",
    container,
    "--hostname",
    container.slice(name.length + 1),
    "--network",
    name,
    "-v",
    `${name}:/data`,
    ...options,
    ...Object.entries(environment).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    image,
    ...command,
  );
  await docker("cp", path, `${container}:/run/secrets/gateway.json`);
  await docker(
    "cp",
    `${fileURLToPath(new URL("container/", import.meta.url))}.`,
    `${container}:/opt/gateway/dist/`,
  );
  return container;
}
const once = async (
  label: string,
  image: string,
  configuration: object,
  command: string[],
  options: string[] = [],
): Promise<string> =>
{
  const c = await create(`${name}-${label}`, image, configuration, command, options);
  try
  {
    return await docker("start", "-a", c) || await docker("logs", c);
  }
  catch (error)
  {
    console.log(await docker("logs", c));
    throw error;
  }
  finally
  {
    await docker("rm", "-f", c);
  }
};
const node = (label: string, script: string, ...a: string[]) =>
  once(label, newImage, sqlite, [`/opt/gateway/dist/${script}`, ...a], ["--entrypoint", "node"]);
const port = async (container: string, inner: number) =>
  Number((await docker("port", container, String(inner))).split("\n")[0]!.split(":").at(-1));
const serve = (label: string, image: string, configuration: object) =>
  create(`${name}-${label}`, image, configuration, ["serve"], ["-p", "8080"]);
const ready = async (c: string) =>
  (await fetch(`http://${host}:${await port(c, 8080)}/health/ready`, { signal: AbortSignal.timeout(1000) }))
    .ok;
const http = async (c: string) =>
  new GatewayRemoteClient(
    scope,
    new GatewayHttpClient({
      url: `http://${host}:${await port(c, 8080)}`,
      token,
      timeoutMs: 30000,
      pollIntervalMs: 50,
    }),
  );
const message = (text: string) => ({
  channel: "WHATSAPP" as const,
  senderAddress: `${number}@s.whatsapp.net`,
  recipientAddress: "5511000000001@s.whatsapp.net",
  idempotencyKey: text,
  contentKind: "TEXT" as const,
  text,
});
interface Media
{
  readonly sourceId: string;
  readonly sha256: string;
}
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const wrongMedia = async (c: string, list: readonly Media[]) =>
{
  const wire = (await http(c)).wire as GatewayHttpClient;
  const wrong: string[] = [];
  for (const [i, item] of list.entries())
  {
    try
    {
      const opened = await wire.openMedia(scope, item.sourceId);
      if (digest(new Uint8Array(await new Response(opened.body).arrayBuffer())) !== item.sha256)
      {
        wrong.push(`${i} differs`);
      }
    }
    catch (error)
    {
      wrong.push(`${i} ${String(error)}`);
    }
  }
  return wrong;
};
// A table without rows is equal without having been tested.
const filled = (tables: Record<string, string>) =>
  ["media", "delivery", "webhook_destination", "webhook_delivery"].every(table =>
    Number(tables[table]!.split("/")[0]) > 0
  );
const started = Date.now();
try
{
  await docker("network", "create", name);
  await docker("volume", "create", name);
  await docker(
    "run",
    "-d",
    "--name",
    `${name}-pg`,
    "--network",
    name,
    "-e",
    "POSTGRES_USER=fixture_admin",
    "-e",
    "POSTGRES_PASSWORD=admin-fixture",
    "-e",
    "POSTGRES_DB=fixture",
    "postgres:18",
  );
  await docker(
    "run",
    "-d",
    "--name",
    `${name}-redis`,
    "--network",
    name,
    "-p",
    "6379",
    "redis:8.2.10",
    "redis-server",
    "--appendonly",
    "yes",
    "--appendfsync",
    "everysec",
    "--maxmemory-policy",
    "noeviction",
  );
  await create(`${name}-s3`, newImage, sqlite, ["/opt/gateway/dist/s3.mjs"], [
    "--entrypoint",
    "node",
    "-p",
    "9000",
  ]);
  await docker("start", `${name}-s3`);
  const bucketWrites = async () =>
    await (await fetch(`http://${host}:${await port(`${name}-s3`, 9000)}/writes`, {
      signal: AbortSignal.timeout(5000),
    })).json() as Record<string, number>;
  await until("bucket", async () =>
  {
    await bucketWrites();
    return true;
  });
  const redisUrl = `redis://${host}:${await port(`${name}-redis`, 6379)}`;
  const wa = createClient({ url: `${redisUrl}/1` }), streams = createClient({ url: redisUrl });
  wa.on("error", () => undefined);
  streams.on("error", () => undefined);
  await until("redis", async () =>
  {
    if (!wa.isOpen) await wa.connect();
    if (!streams.isOpen) await streams.connect();
    return true;
  });
  await until("postgres", async () =>
  {
    await docker(
      "exec",
      `${name}-pg`,
      "pg_isready",
      "-h",
      "127.0.0.1",
      "-U",
      "fixture_admin",
      "-d",
      "fixture",
    );
    return true;
  });
  const ledger = async () =>
    (await wa.lRange("wa:sent", 0, -1)).map(v =>
      JSON.parse(v) as { gateway: string; text: string; id: string }
    );
  const sessions = async () =>
    (await wa.lRange("wa:sessions", 0, -1)).map(v => JSON.parse(v) as { gateway: string; at: number });
  const burst = async (length: number) =>
  {
    const from = Date.now();
    const names = await Promise.all(
      Array.from(
        { length },
        () => client.groupName(accountId, group).catch((e: Error) => `FAILED ${e.message}`),
      ),
    );
    return {
      asked: length,
      seconds: (Date.now() - from) / 1000,
      answeredBy: [...new Set(names.filter(n => n.startsWith("Group ")))],
      failed: names.filter(n => !n.startsWith("Group ")),
    };
  };
  let arrived = 0;
  const arrive = async (label: string) =>
  {
    const chat = "5511000000002@s.whatsapp.net";
    await wa.rPush(
      "wa:inbox",
      JSON.stringify({
        channel: "WHATSAPP",
        receivingAddress: `${number}@s.whatsapp.net`,
        chatAddress: chat,
        senderAddress: chat,
        mentionsReceiver: false,
        channelMessageId: `${label}-${++arrived}`,
        occurredAt: new Date().toISOString(),
        contentKind: "TEXT",
        text: `${label} ${arrived}`,
      }),
    );
  };
  const observed = async () =>
    ((await streams.xRange(gatewayStreamNames(prefix, scope).events, "-", "+")) ?? []).map(r =>
      JSON.parse(r.message["payload"]!)
    ).filter(e => e.type === "com.digows.whatsapp.message.received.v1").map(e => ({
      event: e.id as string,
      message: e.data.message.channelMessageId as string,
    }));
  const redisClient = (timeoutMs = 280000) =>
    new GatewayRemoteClient(
      scope,
      new GatewayRedisClient({
        ...scope,
        url: redisUrl,
        prefix,
        resultGroup: `check-${randomUUID()}`,
        timeoutMs,
      }),
    );

  // The old gateway, with a file of a busy workspace's size.
  await once("migrate-old", oldImage, sqlite, ["migrate"]);
  const { bytes, stored, unread } = JSON.parse(
    await node("fill", "fill.mjs", file, workspaceId, accountId, number, bucketIn, destinationId),
  ) as { bytes: number; stored: Media[]; unread: Media[] };
  console.log("file", JSON.stringify({ bytes, mediaFiles: stored.length }));
  const old = await serve("old", oldImage, sqlite);
  await docker("start", old);
  await until("old ready", () => ready(old));
  await until("old connected", async () => (await (await http(old)).account()).state === "CONNECTED");
  const client = redisClient();
  await (client.wire as GatewayRedisClient).start();
  const servedBefore = [...stored, unread[0]!];
  const wrongBefore = await wrongMedia(old, servedBefore);
  say(
    "1. the old gateway serves every media file before the copy, and stores one",
    wrongBefore.length === 0,
    { files: servedBefore.length, wrong: wrongBefore },
  );
  for (let i = 0; i < 5; i++)
  {
    await client.send(accountId, message(`old gateway ${i}`));
    await arrive("old");
  }
  console.log("one old gateway", JSON.stringify(await burst(20)));
  await until("old inbound", async () => new Set((await observed()).map(v => v.message)).size === arrived);

  // Prepared before the stop: the empty schema and its restricted role.
  const admin = {
    ...postgresql,
    storage: { ...postgresql.storage, url: pgIn("fixture_admin", "admin-fixture") },
  };
  await once("migrate-new", newImage, admin, ["migrate"]);
  await docker(
    "exec",
    `${name}-pg`,
    "psql",
    "-q",
    "-U",
    "fixture_admin",
    "-d",
    "fixture",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    `CREATE ROLE gateway_runtime LOGIN PASSWORD 'runtime-fixture' NOSUPERUSER NOBYPASSRLS NOINHERIT; GRANT USAGE ON SCHEMA ${schema} TO gateway_runtime; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA ${schema} TO gateway_runtime; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO gateway_runtime;`,
  );
  const a = await serve("a", newImage, postgresql), b = await serve("b", newImage, postgresql);

  // The stop.
  const marks: Record<string, number> = { start: Date.now() };
  const mark = (k: string) =>
  {
    marks[k] = Date.now();
  };
  const heldSend = delay(500).then(() => client.send(accountId, message("asked during the stop")));
  heldSend.catch(() => undefined);
  await docker("stop", "-t", "60", old);
  mark("oldStopped");
  await arrive("during-stop");
  const imported = await once("import", newImage, postgresql, ["import-sqlite", "--source", file]);
  mark("imported");
  {
    const compared = JSON.parse(
      await node("compare", "compare.mjs", file, pgIn("fixture_admin", "admin-fixture"), schema),
    );
    say(
      "1. copy: every row equal, with media, deliveries and webhooks",
      compared.different === 0 && filled(compared.tables),
      compared.tables,
    );
    mark("compared");
  }
  await docker("start", a, b);
  mark("started");
  await until(
    "new connected",
    async () =>
      (await ready(a)) && (await ready(b)) && (await (await http(a)).account()).state === "CONNECTED",
  );
  mark("connected");
  await client.groupName(accountId, group);
  mark("answered");
  await heldSend;
  console.log("import", imported.split("\n").at(-1));
  const segment = (from: string, to: string) => Number(((marks[to]! - marks[from]!) / 1000).toFixed(1));
  console.log(
    "OFF",
    JSON.stringify({
      stopOld: segment("start", "oldStopped"),
      importAndItsChecks: segment("oldStopped", "imported"),
      startContainers: segment("compared", "started"),
      connect: segment("started", "connected"),
      firstAnswer: segment("connected", "answered"),
      offSeconds: Number((segment("start", "imported") + segment("compared", "answered")).toFixed(1)),
    }),
  );

  // Every route an application uses, through each instance.
  for (const [label, c] of [["a", a], ["b", b]] as const)
  {
    const direct = await http(c), wire = direct.wire as GatewayHttpClient;
    const text = `through ${label}`;
    const sent = await direct.send(accountId, message(text));
    await direct.presence(accountId, "5511000000001@s.whatsapp.net", true);
    const ok = (await direct.account()).state === "CONNECTED" && (await wire.desired(scope)).enabled
      && sent.state === "ACCEPTED" && (await direct.operation(accountId, text)).state === "ACCEPTED"
      && (await direct.lookupContactAddress(accountId, "5511000000001")).status === "REGISTERED"
      && (await direct.operation(accountId, "old gateway 1")).state === "ACCEPTED"
      && (await direct.history("5511000000002@s.whatsapp.net")).messages.length > 0;
    say(`2. routes over HTTP through ${label}`, ok);
    const wrong = await wrongMedia(c, [...servedBefore, unread[1]!]);
    say(`2. every media file through ${label}, one of them new`, wrong.length === 0, {
      files: servedBefore.length + 1,
      wrong,
    });
  }
  const newRate = await burst(100);
  say("2. 100 group.get, none unavailable", newRate.failed.length === 0, newRate);
  say("2. group.list", (await client.groups(accountId)).length === 1);
  const off = new GatewayRemoteClient(
    { workspaceId, accountId: offAccountId },
    new GatewayRedisClient({
      workspaceId,
      accountId: offAccountId,
      url: redisUrl,
      prefix,
      resultGroup: `off-${randomUUID()}`,
      timeoutMs: 20000,
    }),
  );
  await (off.wire as GatewayRedisClient).start();
  say("2. account without owner answers a query", (await off.account()).accountId === offAccountId);
  off.send(offAccountId, message("to an account that is off")).catch(() => undefined);
  let taken = "";
  await until(
    "command taken in",
    async () =>
      (taken = await docker(
        "exec",
        `${name}-pg`,
        "psql",
        "-At",
        "-U",
        "fixture_admin",
        "-d",
        "fixture",
        "-c",
        `SELECT state FROM ${schema}.command WHERE account_id='${offAccountId}'`,
      )) !== "",
  ).catch(() => undefined);
  say("2. account without owner takes in a command", taken === "PENDING", taken);
  await off.close();

  // The owner stops in the middle of a conversation: killed, then as in a rolling update.
  for (const how of ["killed", "stopped"] as const)
  {
    const owner = (await sessions()).at(-1)!.gateway;
    const c = `${name}-${owner}`;
    const before = Date.now();
    let goneAt = 0;
    const texts = Array.from({ length: 40 }, (_, i) => `${how} ${i}`);
    const results: Promise<[string, string]>[] = [];
    let gone: Promise<unknown> | undefined;
    let held: string | null = null;
    for (const [i, text] of texts.entries())
    {
      results.push(
        client.send(accountId, message(text)).then(
          r => [text, r.state],
          (e: Error) => [text, `ERROR ${e.message}`],
        ),
      );
      await arrive(how);
      await delay(100);
      // The stop has to find a message being sent. Commands are taken in batches, so a fixed moment usually misses.
      if (i === 15 && how === "stopped")
      {
        await wa.set("wa:hold", "1");
        await until("a send held", async () => (held = await wa.lIndex("wa:held", -1)) !== null);
      }
      if (i === 15) goneAt = Date.now();
      if (i === 15) gone = how === "killed" ? docker("kill", c) : docker("stop", "-t", "60", c);
    }
    await gone;
    const states = await Promise.all(results);
    await until("inbound", async () =>
      new Set((await observed()).map(v => v.message)).size === arrived, 240000);
    const count = new Map<string, number>();
    for (const v of await ledger())
    {
      count.set(v.text, (count.get(v.text) ?? 0) + 1);
    }
    // An error, or FAILED, is a message lost on the stop. UNKNOWN is honest when it was sent once or not at all.
    const times = (text: string) =>
      count.get(text) ?? 0;
    const unknown = states.filter(([, s]) =>
      s === "UNKNOWN"
    );
    const wrong = states.filter(([t, s]) =>
      s === "ACCEPTED" ? times(t) !== 1 : s !== "UNKNOWN" || times(t) > 1
    );
    // What the gateway itself says of the sends it was ending, by event and key digest, without text or number.
    const lines = (await docker("logs", c)).split("\n").flatMap(line =>
    {
      try
      {
        return [JSON.parse(line) as Record<string, unknown>];
      }
      catch
      {
        return [];
      }
    });
    console.log(
      `log ${how} ${c.slice(name.length + 1)} ${lines.length} lines`,
      JSON.stringify(
        lines.filter(v => /^(gateway_send|runtime_stop|gateway_session)/.test(String(v["event"]))).slice(-12)
          .map(v => [v["time"], v["event"], v["state"] ?? v["operationKeyDigest"]]),
      ),
    );
    const interrupted = lines.filter(v => v["event"] === "gateway_send_interrupted").length;
    if (how === "stopped")
    {
      say(
        "2. owner stopped: the message it was sending went out once, through the next owner",
        held !== null && interrupted === 1 && times(held) === 1
          && (await ledger()).find(v => v.text === held)?.gateway !== owner,
        { held, interrupted },
      );
    }
    const next = (await sessions()).find(v => v.at > before && v.gateway !== owner);
    say(`2. owner ${how}: no message sent twice or lost`, wrong.length === 0, {
      sent: states.length,
      accepted: states.filter(([, s]) => s === "ACCEPTED").length,
      unknown: unknown.map(([t]) => [t, times(t)]),
      wrong: wrong.map(([t, s]) => [t, s, times(t)]),
      leftToTheNextOwner: interrupted,
      otherConnectedAfterSeconds: next ? (next.at - goneAt) / 1000 : null,
    });
    const seen = await observed();
    const events = new Map(seen.map(v => [v.event, v.message]));
    say(
      `2. owner ${how}: no message received twice or lost`,
      events.size === arrived && new Set(events.values()).size === arrived,
      { received: arrived, events: events.size, entries: seen.length },
    );
    await docker("start", c);
    await until("both ready", async () => (await ready(a)) && (await ready(b)));
  }

  // The way back.
  await docker("stop", "-t", "60", a, b);
  const exportAt = Date.now();
  await node("folder", "make-directory.mjs", "/data/workspaces/back");
  await once("export", newImage, postgresql, [
    "export-sqlite",
    "--workspace",
    workspaceId,
    "--destination",
    back,
  ]);
  const exportSeconds = (Date.now() - exportAt) / 1000;
  const compared = JSON.parse(
    await node("compare-back", "compare.mjs", back, pgIn("fixture_admin", "admin-fixture"), schema),
  );
  say(
    "3. way back: every row equal, with media, deliveries and webhooks",
    compared.different === 0 && filled(compared.tables),
    compared.tables,
  );
  const previous = await serve("previous", oldImage, {
    ...sqlite,
    storage: { ...sqlite.storage, directory: "/data/workspaces/back" },
  });
  const backAt = Date.now();
  await docker("start", previous);
  await until("the old gateway ready", () => ready(previous));
  await until(
    "the old gateway connected",
    async () => (await (await http(previous)).account()).state === "CONNECTED",
  );
  const everything = [...stored, ...unread];
  const wrongAfter = await wrongMedia(previous, everything);
  say(
    "3. the old gateway serves every media file after the way back, the new gateway's included, and stores one",
    wrongAfter.length === 0,
    { files: everything.length, wrong: wrongAfter },
  );
  say(
    "3. and over Redis",
    digest(await client.readMedia(accountId, unread[1]!.sourceId)) === unread[1]!.sha256,
  );
  const writes = Object.values(await bucketWrites());
  say(
    "3. each media file was stored once",
    writes.length === everything.length && writes.every(v => v === 1),
    { files: writes.length },
  );
  const total = (await ledger()).length;
  const repeated = await client.send(accountId, message("killed 3"));
  await delay(300);
  say(
    "3. the old gateway opens it and does not repeat a message",
    repeated.state === "ACCEPTED" && (await ledger()).length === total,
  );
  const after = await client.send(accountId, message("back on the old gateway"));
  await arrive("back");
  await until("inbound back", async () => new Set((await observed()).map(v => v.message)).size === arrived);
  say(
    "3. the old gateway sends, receives and answers",
    after.state === "ACCEPTED" && (await client.groupName(accountId, group)).startsWith("Group "),
    { exportSeconds, connectSeconds: (Date.now() - backAt) / 1000 },
  );
  await client.close();
  await wa.close();
  await streams.close();
}
catch (error)
{
  failed++;
  console.log("FAIL", error);
  for (const c of ["old", "a", "b", "previous"])
  {
    try
    {
      console.log(`--- ${c}\n${(await docker("logs", "--tail", "25", `${name}-${c}`)).slice(-3500)}`);
    }
    catch
    {
      /* absent */
    }
  }
}
finally
{
  for (const c of (await docker("ps", "-aq", "--filter", `name=${name}`)).split("\n").filter(Boolean))
  {
    await docker("rm", "-f", "-v", c);
  }
  try
  {
    await docker("volume", "rm", name);
    await docker("network", "rm", name);
  }
  catch (error)
  {
    console.log("cleanup", String(error));
  }
  rmSync(directory, { recursive: true, force: true });
}
console.log(`${failed ? "FAILED" : "PASSED"} in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exit(failed ? 1 : 0);
