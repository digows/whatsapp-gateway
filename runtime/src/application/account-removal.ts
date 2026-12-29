import {
  type Account,
  type AccountRemovalResult,
  AccountRemovalResultSchema,
  type AccountScope,
  type DesiredAccount,
  type DeviceRemoval,
  GatewayIdentifierSchema,
} from "@digows/whatsapp-gateway-contracts";
import pino, { type Logger } from "pino";
import { describeWhatsAppError } from "../domain/error-details.ts";
import {
  AccountOwnedError,
  GatewayConflictError,
  GatewayResourceUnavailableError,
} from "../domain/errors.ts";
import type { AccountLease } from "../domain/gateway-store.ts";
import type { AccountMediaRemover } from "../domain/media-storage.ts";
import type { GatewayConnectionFactory } from "./gateway.ts";

export interface RemovableAccountStore
{
  readonly workspaceId: string;
  account(accountId: string): Promise<Account>;
  /** Takes the exclusive ownership without publishing anything. */
  acquireForRemoval(accountId: string): Promise<AccountLease>;
  /** Refuses with GatewayEventsPendingError while one of these streams lacks an event of the account. */
  assertEventsPublished(accountId: string, streams: readonly string[]): Promise<void>;
  /** Erases the account, unless one of these streams lacks an event of it. */
  eraseAccount(lease: AccountLease, streams: readonly string[]): Promise<void>;
  /** Leaves no copy of erased rows in the database's own files. */
  discardErasedLog(): void;
}
export interface AccountDesiredState
{
  desired(accountId: string): Promise<DesiredAccount>;
}
export interface AccountStreamRemover
{
  /** The streams that this gateway copies the account's events to; none when it does not serve the account. */
  publishedStreams(accountId: string): readonly string[];
  removeAccount(accountId: string): Promise<void>;
}
/**
 * Removes an account that is off: unlinks its device from WhatsApp and erases its data. The data is erased even when
 * WhatsApp could not be told. Every step can be repeated, so a removal that failed is finished by asking for it again.
 * An event not yet copied to Redis is never erased: until it is copied, the removal is refused.
 */
export class AccountRemoval
{
  constructor(
    private readonly store: RemovableAccountStore,
    private readonly fleet: AccountDesiredState,
    private readonly connect: GatewayConnectionFactory,
    private readonly streams: AccountStreamRemover,
    private readonly media: AccountMediaRemover | null,
    /** Accounts that the operator's configuration names; they would come back on the next start. */
    private readonly configured: ReadonlySet<string>,
    private readonly logger: Logger = pino(),
  )
  {}
  async remove(requestedAccountId: string): Promise<AccountRemovalResult>
  {
    const accountId = GatewayIdentifierSchema.parse(requestedAccountId);
    const scope: AccountScope = { workspaceId: this.store.workspaceId, accountId };
    if (this.configured.has(accountId)) throw new GatewayConflictError("Account is in the configuration");
    const device = await this.eraseData(accountId);
    this.store.discardErasedLog();
    await this.streams.removeAccount(accountId);
    await this.media?.removeAccount(scope);
    this.logger.info({ event: "gateway_account_removed", ...scope, device });
    return AccountRemovalResultSchema.parse({ ...scope, apiVersion: "1", device });
  }
  private async eraseData(accountId: string): Promise<DeviceRemoval>
  {
    try
    {
      await this.store.account(accountId);
    }
    catch (error)
    {
      if (error instanceof GatewayResourceUnavailableError) return "NOT_LINKED";
      throw error;
    }
    if ((await this.fleet.desired(accountId)).enabled) throw new GatewayConflictError("Account is enabled");
    let lease: AccountLease;
    try
    {
      lease = await this.store.acquireForRemoval(accountId);
    }
    catch (error)
    {
      if (error instanceof AccountOwnedError) throw new GatewayConflictError("Account is still stopping");
      throw error;
    }
    try
    {
      if ((await this.fleet.desired(accountId)).enabled) throw new GatewayConflictError("Account is enabled");
      const streams = this.streams.publishedStreams(accountId);
      // Before the device is unlinked, so that a refusal changes nothing; the erasure checks it again.
      await this.store.assertEventsPublished(accountId, streams);
      const device = await this.unlink(lease);
      await this.store.eraseAccount(lease, streams);
      return device;
    }
    finally
    {
      await lease.release();
    }
  }
  private async unlink(lease: AccountLease): Promise<DeviceRemoval>
  {
    try
    {
      return await this.connect(await this.store.account(lease.accountId), lease).unlink();
    }
    catch (error)
    {
      this.logger.warn({
        event: "gateway_account_unlink_failed",
        workspaceId: lease.workspaceId,
        accountId: lease.accountId,
        failure: describeWhatsAppError(error),
      });
      return "UNLINK_FAILED";
    }
  }
}
