import { z } from "zod";
import { AccountScopeSchema } from "./gateway.ts";

/**
 * What became of the account's linked device: WhatsApp was sent the unlink, which it does not confirm; there was no
 * linked device, as when the removal is repeated; or WhatsApp could not be told. The account is erased in all three.
 */
export const DeviceRemovalSchema = z.enum(["UNLINK_SENT", "NOT_LINKED", "UNLINK_FAILED"]);
export type DeviceRemoval = z.infer<typeof DeviceRemovalSchema>;
/** The account is erased: its data in the database, its Redis streams and its stored media. */
export const AccountRemovalResultSchema = AccountScopeSchema.extend({
  apiVersion: z.literal("1"),
  device: DeviceRemovalSchema,
});
export type AccountRemovalResult = z.infer<typeof AccountRemovalResultSchema>;
