import { z } from "zod";
import { AccountScopeSchema, ExpectedAddressSchema, GatewayIdentifierSchema } from "./gateway.ts";
export const DesiredAccountRequestSchema = AccountScopeSchema.extend({
  apiVersion: z.literal("1"),
  expectedRevision: z.number().int().nonnegative().max(2147483646),
  enabled: z.boolean(),
});
export type DesiredAccountRequest = z.infer<typeof DesiredAccountRequestSchema>;
export const DesiredAccountSchema = AccountScopeSchema.extend({
  apiVersion: z.literal("1"),
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  assignedRuntimeId: GatewayIdentifierSchema.nullable(),
  attemptedRevision: z.number().int().nonnegative(),
  blockedRevision: z.number().int().nonnegative(),
});
export type DesiredAccount = z.infer<typeof DesiredAccountSchema>;
/** Registers an account at runtime, to pair only with the expected number; enabling it stays a desired-state change. */
export const AccountRegistrationRequestSchema = AccountScopeSchema.extend({
  apiVersion: z.literal("1"),
  expectedAddress: ExpectedAddressSchema,
});
export type AccountRegistrationRequest = z.infer<typeof AccountRegistrationRequestSchema>;
