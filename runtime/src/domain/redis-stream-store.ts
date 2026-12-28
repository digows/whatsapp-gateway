import type {
  AccountScope,
  GatewayCloudEvent,
  GatewayStreamNames,
  GatewayStreamReceipt,
} from "@digows/whatsapp-gateway-contracts";
import type { GatewayPrincipal } from "./authorization.ts";
export type GatewayStreamKind = "events" | "results";
export interface ClaimedStreamPublication extends AccountScope
{
  readonly stream: string;
  readonly token: string;
  /** The waiting entries of the stream, in order and at least one. They are published together or claimed again. */
  readonly events: readonly GatewayCloudEvent[];
}
export interface StreamPublicationWork
{
  readonly claim: ClaimedStreamPublication | null;
  readonly advanced: boolean;
}
export interface RedisStreamStore
{
  readonly workspaceId: string;
  /** Every account of the workspace, created by configuration or at runtime. */
  accountIds(): Promise<readonly string[]>;
  register(accountId: string, streams: GatewayStreamNames): Promise<void>;
  intake(
    principal: GatewayPrincipal,
    accountId: string,
    stream: string,
    messageId: string,
    payload: string,
  ): Promise<GatewayStreamReceipt>;
  publication(
    accountId: string,
    stream: string,
    kind: GatewayStreamKind,
    lifetimeMs: number,
  ): Promise<StreamPublicationWork>;
  published(claim: ClaimedStreamPublication): Promise<boolean>;
  releasePublication(claim: ClaimedStreamPublication): Promise<void>;
}
