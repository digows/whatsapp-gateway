import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MissingEnvironmentVariableError,
  resolveEnvironmentValues,
} from "../src/application/configuration/environment-values.ts";
const temporaryRoot = process.env["TMPDIR"];
if (!temporaryRoot) throw new Error("Explicit owned fixtures required");
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const workspaceId = "00000000-0000-4000-8000-000000000001";
const accountId = "00000000-0000-4000-8000-000000000002";
const token = "synthetic-token-with-more-than-32-characters";
function operatorConfiguration(directory: string, httpToken: unknown): object
{
  return {
    storage: { engine: "sqlite", mode: "local", directory: join(directory, "workspaces") },
    workspaces: [{ workspaceId, accounts: [{ accountId, enabled: false }] }],
    principals: [{ id: "operator", httpToken, grants: [{ workspaceId, accountIds: [accountId] }] }],
  };
}
test("a configuration value comes from the environment, inside objects and arrays", () =>
{
  assert.deepEqual(
    resolveEnvironmentValues(
      { url: { env: "URL" }, list: [{ token: { env: "TOKEN" } }, { env: "TOKEN" }, 1, null, true] },
      { URL: "redis://synthetic", TOKEN: "synthetic" },
    ),
    { url: "redis://synthetic", list: [{ token: "synthetic" }, "synthetic", 1, null, true] },
  );
});
test("a missing or empty variable fails with its name only", () =>
{
  for (const environment of [{ OTHER: "synthetic-secret" }, { OTHER: "synthetic-secret", TOKEN: "" }])
  {
    assert.throws(
      () => resolveEnvironmentValues([{ env: "OTHER" }, { env: "TOKEN" }], environment),
      (error: unknown) =>
        error instanceof MissingEnvironmentVariableError && error.variable === "TOKEN"
        && !error.message.includes("synthetic-secret"),
    );
  }
});
test("what is not exactly a variable name stays as written", () =>
{
  const input = {
    withOthers: { env: "TOKEN", other: 1 },
    notText: { env: 1 },
    text: "{\"env\":\"TOKEN\"}",
    empty: {},
    nested: [[], [{ level: "info" }]],
  };
  assert.deepEqual(resolveEnvironmentValues(input, { TOKEN: "synthetic" }), input);
});
test("the compiled CLI reads secrets from the environment and never prints one", async () =>
{
  const directory = await mkdtemp(join(temporaryRoot, "gateway-environment-"));
  const filename = join(directory, "operator.json");
  const migrate = async (httpToken: unknown, environment: Record<string, string>) =>
  {
    await writeFile(filename, JSON.stringify(operatorConfiguration(directory, httpToken)), { mode: 0o600 });
    const result = spawnSync(process.execPath, [cli, "migrate", "--config", filename], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"], ...environment },
    });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  try
  {
    const resolved = await migrate({ env: "SYNTHETIC_HTTP_TOKEN" }, { SYNTHETIC_HTTP_TOKEN: token });
    assert.equal(resolved.status, 0, resolved.output);
    const written = await migrate(token, {});
    assert.equal(written.status, 0, written.output);
    const missing = await migrate({ env: "SYNTHETIC_HTTP_TOKEN" }, { SYNTHETIC_OTHER: token });
    assert.equal(missing.status, 1);
    assert.ok(missing.output.includes("\"cliFailure\":\"CONFIG_ENV_MISSING\""));
    assert.ok(missing.output.includes("\"variable\":\"SYNTHETIC_HTTP_TOKEN\""));
    // Too short for the schema: the refusal does not show what the variable held.
    const refused = await migrate({ env: "SYNTHETIC_HTTP_TOKEN" }, {
      SYNTHETIC_HTTP_TOKEN: "synthetic-short",
    });
    assert.equal(refused.status, 1);
    assert.ok(refused.output.includes("\"cliFailure\":\"CONFIG_INVALID\""));
    const mixed = await migrate({ env: "SYNTHETIC_HTTP_TOKEN", other: 1 }, { SYNTHETIC_HTTP_TOKEN: token });
    assert.equal(mixed.status, 1);
    assert.ok(mixed.output.includes("\"cliFailure\":\"CONFIG_INVALID\""));
    for (const { output } of [resolved, written, missing, refused, mixed])
    {
      assert.ok(!output.includes(token) && !output.includes("synthetic-short"));
    }
  }
  finally
  {
    await rm(directory, { recursive: true, force: true });
  }
});
