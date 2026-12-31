import { createHash } from "node:crypto";
import type { Logger } from "pino";
import { describeWhatsAppError } from "../../domain/error-details.ts";
import type { SocketConfiguration } from "./baileys-connection.ts";
type NativeLogger = NonNullable<SocketConfiguration["logger"]>;
type NativeLogLevel = "trace" | "debug" | "info" | "warn" | "error";
const safeSignals = new Set([
  "connected to WA",
  "not logged in, attempting registration...",
  "pair success recv",
  "pairing configured successfully, expect to restart the connection...",
  "connection errored",
  "Event buffer destroyed",
  "recv xml",
  "xml send",
  "closing socket",
  "opened connection to WA",
  "stream errored out",
]);
/** WhatsApp's stream error names, such as conflict or device_removed: never an address, key or free text. */
const streamErrorToken = /^[A-Za-z0-9_.-]{1,64}$/u;

type StreamErrorDetails = {
  reason?: string;
  /** For the reason `ack`, the kind of stanza that WhatsApp never saw acknowledged. */
  class?: string;
  type?: string;
  code?: string;
};
/** Protocol objects and free-form strings may contain QR/auth keys, JIDs or message bodies. */
export class BaileysProtocolLogger implements NativeLogger
{
  constructor(
    private readonly logger: Logger,
    private readonly intentionallyStopping: () => boolean = () => false,
  )
  {}
  get level(): string
  {
    return this.logger.level;
  }
  set level(value: string)
  {
    this.logger.level = value;
  }
  child(_bindings: Record<string, unknown>): NativeLogger
  {
    return new BaileysProtocolLogger(this.logger, this.intentionallyStopping);
  }
  trace(value: unknown, message?: string): void
  {
    this.write("trace", value, message);
  }
  debug(value: unknown, message?: string): void
  {
    this.write("debug", value, message);
  }
  info(value: unknown, message?: string): void
  {
    this.write("info", value, message);
  }
  warn(value: unknown, message?: string): void
  {
    this.write("warn", value, message);
  }
  error(value: unknown, message?: string): void
  {
    this.write("error", value, message);
  }
  private write(level: NativeLogLevel, value: unknown, message?: string): void
  {
    const candidate = message ?? (typeof value === "string" ? value : "");
    if (candidate === "connection errored" && this.intentionallyStopping())
    {
      this.logger.debug({ event: "socket_closed_intentionally" });
      return;
    }

    const failure = typeof value === "object" && value !== null && "err" in value
      ? describeWhatsAppError(value.err)
      : undefined;
    const streamError = candidate === "stream errored out" ? describeStreamError(value) : undefined;
    this.logger[level]({
      event: "baileys_protocol",
      signal: safeSignals.has(candidate) ? candidate : "unclassified",
      ...(candidate && !safeSignals.has(candidate)
        ? { signalHash: createHash("sha256").update(candidate).digest("hex") }
        : {}),
      ...(failure ? { failure } : {}),
      ...(streamError ? { streamError } : {}),
    });
  }
}

/** The reason WhatsApp gave for closing the stream: the reason element's name, class and type, and the stream code. */
function describeStreamError(value: unknown): StreamErrorDetails | undefined
{
  if (typeof value !== "object" || value === null) return undefined;
  const reasonNode = "reasonNode" in value ? value.reasonNode : undefined;
  const fullErrorNode = "fullErrorNode" in value ? value.fullErrorNode : undefined;
  const reason = token(nodeField(reasonNode, "tag"));
  const stanzaClass = token(nodeAttribute(reasonNode, "class"));
  const type = token(nodeAttribute(reasonNode, "type"));
  const code = token(nodeAttribute(fullErrorNode, "code"));
  if ([reason, stanzaClass, type, code].every((detail) => detail === undefined)) return undefined;
  return {
    ...(reason === undefined ? {} : { reason }),
    ...(stanzaClass === undefined ? {} : { class: stanzaClass }),
    ...(type === undefined ? {} : { type }),
    ...(code === undefined ? {} : { code }),
  };
}

function nodeField(node: unknown, field: string): unknown
{
  if (typeof node !== "object" || node === null) return undefined;
  const value: unknown = Reflect.get(node, field);
  return value;
}

function nodeAttribute(node: unknown, attribute: string): unknown
{
  return nodeField(nodeField(node, "attrs"), attribute);
}

function token(value: unknown): string | undefined
{
  return typeof value === "string" && streamErrorToken.test(value) ? value : undefined;
}
