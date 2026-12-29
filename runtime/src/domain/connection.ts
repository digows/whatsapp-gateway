import type {
  Account,
  ContactRegistration,
  DeliveryObservation,
  DeviceRemoval,
  GatewayGroupEntry,
  GroupMembershipChange,
  InboundMessage,
  OutboundMessage,
  SessionState,
} from "@digows/whatsapp-gateway-contracts";
import type { AnyMessageContent, GroupMetadata, MiscMessageGenerationOptions } from "baileys";
import type { WhatsAppSendReceipt } from "./accepted-outbound-part.ts";
import type { SendAttempt } from "./send-attempt.ts";

export interface PreparedWhatsAppSend
{
  readonly recipientAddress: string;
  readonly content: AnyMessageContent;
  readonly options: MiscMessageGenerationOptions;
  /** What WhatsApp says of the group this goes to, read before the send so that it needs no answer once it started. */
  readonly groupMetadata?: GroupMetadata;
}

export interface ConnectionEvents
{
  /** A pairing code is a credential: it is published with the account state and never logged. */
  state(state: SessionState, nativeJid?: string, qr?: string, pairingCode?: string): Promise<void>;
  receipt(observation: DeliveryObservation): Promise<void>;
  rejected(native: string, errorName: string): Promise<void>;
  received(message: InboundMessage, native: string): Promise<void>;
  groupMembershipChanged(change: GroupMembershipChange): Promise<void>;
}
export interface WhatsAppConnection
{
  start(account: Account, events: ConnectionEvents): Promise<void>;
  lookupContactAddress(address: string): Promise<ContactRegistration>;
  /** The current name of a group chat the account belongs to. */
  readGroupName(chatAddress: string): Promise<string>;
  /** Every group chat the account currently takes part in, with its current name. */
  listGroups(): Promise<readonly GatewayGroupEntry[]>;
  prepare(message: OutboundMessage, index: number, nativeId: string): Promise<PreparedWhatsAppSend>;
  /** Calls `attempt.dispatch()` right before the message is written, and does not write it when that throws. */
  send(prepared: PreparedWhatsAppSend, attempt: SendAttempt): Promise<WhatsAppSendReceipt | void>;
  presence(chat: string, composing: boolean): Promise<void>;
  stop(): Promise<void>;
  /**
   * Instead of `start`: connects only to unlink the account's device from WhatsApp, within a time limit, and reports
   * nothing of what it receives. It fails when WhatsApp could not be told.
   */
  unlink(): Promise<Exclude<DeviceRemoval, "UNLINK_FAILED">>;
}
