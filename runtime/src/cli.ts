#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import pino from "pino";
import {
  MissingEnvironmentVariableError,
  resolveEnvironmentValues,
} from "./application/configuration/environment-values.ts";
import { componentLogger, createRuntimeLogger } from "./application/configuration/logging.ts";
import { GatewayRuntimeConfigurationSchema } from "./application/configuration/runtime-configuration.ts";
import {
  migrateGatewayRuntimeStorage,
  revertGatewayRuntimeStorage,
  verifyGatewayRuntimeStorage,
} from "./application/configuration/storage-configuration.ts";
import { GatewayRuntime } from "./application/runtime.ts";
import { describeWhatsAppError } from "./domain/error-details.ts";
import { exportSqliteStorage, importSqliteStorage } from "./infrastructure/sql/storage-copy.ts";
type GatewayCliFailureCode =
  | "UNSUPPORTED_COMMAND"
  | "INVALID_ARGUMENTS"
  | "CONFIG_REQUIRED"
  | "CONFIG_UNREADABLE"
  | "CONFIG_INVALID_JSON"
  | "CONFIG_ENV_MISSING"
  | "CONFIG_INVALID";
class GatewayCliFailure extends Error
{
  constructor(readonly code: GatewayCliFailureCode, readonly variable?: string)
  {
    super(code);
    this.name = "GatewayCliFailure";
  }
}
async function main(): Promise<void>
{
  const arguments_ = process.argv.slice(2);
  if (arguments_.length === 1 && arguments_[0] === "--help")
  {
    process.stdout.write(
      "whatsapp-gateway [serve|migrate|migrate-down|verify-storage] --config <operator.json>\n"
        + "whatsapp-gateway import-sqlite --config <operator.json> --source <workspace.sqlite>\n"
        + "whatsapp-gateway export-sqlite --config <operator.json> --workspace <id> --destination <workspace.sqlite>\n"
        + "GATEWAY_CONFIG may supply the explicit configuration path.\n",
    );
    return;
  }
  const first = arguments_[0];
  const command = first && !first.startsWith("--") ? arguments_.shift() : "serve";
  if (
    command !== "serve" && command !== "migrate" && command !== "migrate-down" && command !== "verify-storage"
    && command !== "import-sqlite" && command !== "export-sqlite"
  )
  {
    throw new GatewayCliFailure("UNSUPPORTED_COMMAND");
  }
  const options = new Map<string, string>();
  if (arguments_.length % 2 !== 0) throw new GatewayCliFailure("INVALID_ARGUMENTS");
  for (let index = 0; index < arguments_.length; index += 2)
  {
    const name = arguments_[index];
    const value = arguments_[index + 1];
    if (!name?.startsWith("--") || !value || options.has(name))
    {
      throw new GatewayCliFailure("INVALID_ARGUMENTS");
    }
    options.set(name, value);
  }
  const allowed = command === "import-sqlite"
    ? ["--config", "--source"]
    : command === "export-sqlite"
    ? ["--config", "--workspace", "--destination"]
    : ["--config"];
  if ([...options.keys()].some(name => !allowed.includes(name)))
  {
    throw new GatewayCliFailure("INVALID_ARGUMENTS");
  }
  if (allowed.some(name => name !== "--config" && !options.has(name)))
  {
    throw new GatewayCliFailure("INVALID_ARGUMENTS");
  }
  const filename = options.get("--config") ?? process.env["GATEWAY_CONFIG"];
  if (!filename) throw new GatewayCliFailure("CONFIG_REQUIRED");
  let serialized: string;
  try
  {
    serialized = await readFile(filename, "utf8");
  }
  catch
  {
    throw new GatewayCliFailure("CONFIG_UNREADABLE");
  }
  let input: unknown;
  try
  {
    input = JSON.parse(serialized);
  }
  catch
  {
    throw new GatewayCliFailure("CONFIG_INVALID_JSON");
  }
  try
  {
    input = resolveEnvironmentValues(input, process.env);
  }
  catch (error)
  {
    if (!(error instanceof MissingEnvironmentVariableError)) throw error;
    throw new GatewayCliFailure("CONFIG_ENV_MISSING", error.variable);
  }
  const parsed = GatewayRuntimeConfigurationSchema.safeParse(input);
  if (!parsed.success) throw new GatewayCliFailure("CONFIG_INVALID");
  const configuration = parsed.data;
  const logger = componentLogger(
    createRuntimeLogger(configuration.logging),
    configuration.logging,
    "runtime",
  );
  if (command === "migrate")
  {
    await migrateGatewayRuntimeStorage(
      configuration.storage,
      configuration.workspaces.map(value => value.workspaceId),
    );
    logger.info({ event: "storage_migration_completed", storageEngine: configuration.storage.engine });
    return;
  }
  if (command === "migrate-down")
  {
    await revertGatewayRuntimeStorage(
      configuration.storage,
      configuration.workspaces.map(value => value.workspaceId),
    );
    logger.info({ event: "storage_reversion_completed", storageEngine: configuration.storage.engine });
    return;
  }
  if (command === "import-sqlite" || command === "export-sqlite")
  {
    if (configuration.storage.engine !== "postgresql") throw new GatewayCliFailure("CONFIG_INVALID");
    const report = command === "import-sqlite"
      ? await importSqliteStorage(options.get("--source")!, configuration.storage)
      : await exportSqliteStorage(
        configuration.storage,
        options.get("--workspace")!,
        options.get("--destination")!,
      );
    logger.info({
      event: command === "import-sqlite" ? "storage_import_completed" : "storage_export_completed",
      workspaceId: report.workspaceId,
      rows: report.rows,
      keysVerified: report.keysVerified,
    });
    return;
  }
  if (command === "verify-storage")
  {
    await verifyGatewayRuntimeStorage(
      configuration.storage,
      configuration.workspaces.map(value => value.workspaceId),
      logger,
    );
    logger.info({ event: "storage_verification_completed", storageEngine: configuration.storage.engine });
    return;
  }
  const runtime = new GatewayRuntime(configuration);
  let stopping: Promise<void> | undefined;
  const stop = (): void =>
  {
    stopping ??= runtime.close().catch(error =>
    {
      process.exitCode = 1;
      logger.error({ event: "runtime_shutdown_failed", failure: describeWhatsAppError(error) });
    }).finally(() =>
    {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try
  {
    await runtime.start();
  }
  catch (error)
  {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    throw error;
  }
}
void main().catch(error =>
{
  process.exitCode = 1;
  pino().fatal({
    event: "runtime_start_failed",
    failure: describeWhatsAppError(error),
    ...(error instanceof GatewayCliFailure ? { cliFailure: error.code } : {}),
    ...(error instanceof GatewayCliFailure && error.variable ? { variable: error.variable } : {}),
  });
});
