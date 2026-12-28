import { z } from "zod";
import type { ContactRegistration } from "./contact-registration.ts";
import type { OutboundMessage } from "./content/outbound-message.ts";

export const GatewayIdentifierSchema = z.uuid().transform(value => value.toLowerCase());
export const AccountScopeSchema = z.strictObject({
  workspaceId: GatewayIdentifierSchema,
  accountId: GatewayIdentifierSchema,
});
export type AccountScope = z.infer<typeof AccountScopeSchema>;
export const SessionStateSchema = z.enum([
  "STOPPED",
  "CONNECTING",
  "AWAITING_PAIRING",
  "CONNECTED",
  "LOGGED_OUT",
  "FAILED",
]);
export type SessionState = z.infer<typeof SessionStateSchema>;
export const OperationStateSchema = z.enum(["PENDING", "IN_FLIGHT", "ACCEPTED", "FAILED", "UNKNOWN"]);
export type OperationState = z.infer<typeof OperationStateSchema>;
/**
 * The phone number an account must pair with: country code and number in digits, without a plus sign. A Brazilian
 * mobile is accepted with or without its ninth digit, except one whose eight digits start with 7: that one must be
 * given exactly as WhatsApp has it. The pairing code is requested for the number as given.
 */
export const ExpectedAddressSchema = z.string().regex(/^[1-9][0-9]{7,14}$/u);
/**
 * What an account's `nativeJid` carries, in a LOGGED_OUT state only, when the phone that paired is not the expected
 * one: this prefix and the last 4 digits of that phone's number, such as `wrong-number:8841`. It is not an address.
 * The whole number is never kept or published, and the next pairing attempt clears it. A refused phone whose number
 * could not be read has no such value.
 */
export const wrongNumberPrefix = "wrong-number:";
export const AccountSchema = AccountScopeSchema.extend({
  state: SessionStateSchema,
  generation: z.number().int().nonnegative(),
  /** The paired number's address, or the `wrongNumberPrefix` form when another phone was refused. */
  nativeJid: z.string().min(1).nullable(),
  qr: z.string().min(1).nullable(),
  /**
   * The number the account must pair with, or null for an account registered without one. A 4.3 or 4.4 gateway
   * emits no such key, so a missing key reads as null; every 4.5.1 gateway emits it.
   */
  expectedAddress: ExpectedAddressSchema.nullable().default(null),
  /**
   * The code to type on the phone while pairing; a credential, present only while the account awaits pairing. A
   * missing key, from a 4.3 or 4.4 gateway, reads as null.
   */
  pairingCode: z.string().min(1).nullable().default(null),
});
export type Account = Readonly<z.infer<typeof AccountSchema>>;
export const OperationResultSchema = AccountScopeSchema.extend({
  key: z.string().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  nativeIds: z.array(z.string().min(1)).min(1).readonly(),
  acceptedParts: z.number().int().nonnegative(),
  state: OperationStateSchema,
}).superRefine((value, context) =>
{
  if (
    value.acceptedParts > value.nativeIds.length
    || (value.state === "ACCEPTED" && value.acceptedParts !== value.nativeIds.length)
  )
  {
    context.addIssue({ code: "custom", message: "Invalid accepted native message count" });
  }
});
export type OperationResult = Readonly<z.infer<typeof OperationResultSchema>>;
/** A confirmed integration boundary; implementations must not translate UNKNOWN into retry. */
export interface GatewayOperations
{
  lookupContactAddress(accountId: string, address: string): Promise<ContactRegistration>;
  send(accountId: string, message: OutboundMessage): Promise<OperationResult>;
  operation(accountId: string, key: string): Promise<OperationResult>;
  presence(accountId: string, chatId: string, composing: boolean): Promise<void>;
  readMedia(accountId: string, sourceId: string): Promise<Uint8Array>;
  /** The current name of a group chat the account belongs to. */
  groupName(accountId: string, chatAddress: string): Promise<string>;
}
export const DeliveryObservationSchema = z.strictObject({
  channelMessageId: z.string().min(1),
  chatAddress: z.string().nullable(),
  status: z.string().min(1),
});
export type DeliveryObservation = Readonly<z.infer<typeof DeliveryObservationSchema>>;
