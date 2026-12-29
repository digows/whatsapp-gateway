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
  eraseAccount(lease: AccountLease): Promise<void>;
  /** Leaves no copy of erased rows in the database's own files. */
  discardErasedLog(): void;
}
export interface AccountDesiredState
{
  desired(accountId: string): Promise<DesiredAccount>;
}
export interface AccountStreamRemover
{
  removeAccount(accountId: string): Promise<void>;
}
/**
 * Removes an account that is off: unlinks its device from WhatsApp and erases its data. The data is erased even when
 * WhatsApp could not be told. Every step can be repeated, so a removal that failed is finished by asking for it again.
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
      const device = await this.unlink(lease);
      await this.store.eraseAccount(lease);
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
