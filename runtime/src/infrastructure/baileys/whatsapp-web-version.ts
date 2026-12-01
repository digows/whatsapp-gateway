import { fetchLatestWaWebVersion, type WAVersion } from "baileys";
import type { Logger } from "pino";
import { describeWhatsAppError } from "../../domain/error-details.ts";

export type WhatsAppWebVersionFetch = (options: RequestInit) => ReturnType<typeof fetchLatestWaWebVersion>;

const refreshIntervalMs = 6 * 60 * 60 * 1000;
const fetchTimeoutMs = 5000;

/**
 * The WhatsApp Web revision a new socket reports. WhatsApp refuses a revision it considers outdated, and the pinned
 * Baileys default ages with every WhatsApp release, so the current revision is read from WhatsApp Web itself. One
 * process shares the value for six hours. A failed read keeps the last value read, or the Baileys default when none
 * was read yet, and the next socket tries again.
 */
export class WhatsAppWebVersionSource
{
  private latest: WAVersion | undefined;
  private readAt = Number.NEGATIVE_INFINITY;
  private pending: Promise<WAVersion | undefined> | undefined;
  constructor(
    private readonly logger: Logger,
    private readonly fetchVersion: WhatsAppWebVersionFetch = fetchLatestWaWebVersion,
    private readonly now: () => number = Date.now,
  )
  {}
  /** The revision to report, or undefined when only the Baileys default is known. */
  async current(): Promise<WAVersion | undefined>
  {
    if (this.now() - this.readAt < refreshIntervalMs) return this.latest;
    this.pending ??= this.read().finally(() =>
    {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async read(): Promise<WAVersion | undefined>
  {
    const result = await this.fetchVersion({ signal: AbortSignal.timeout(fetchTimeoutMs) });
    if (!result.isLatest)
    {
      this.logger.warn({
        event: "whatsapp_web_version_unavailable",
        version: this.latest?.join(".") ?? "baileys-default",
        failure: describeWhatsAppError(result.error),
      });
      return this.latest;
    }
    if (this.latest?.join(".") !== result.version.join("."))
    {
      this.logger.info({ event: "whatsapp_web_version", version: result.version.join(".") });
    }
    this.latest = result.version;
    this.readAt = this.now();
    return this.latest;
  }
}
