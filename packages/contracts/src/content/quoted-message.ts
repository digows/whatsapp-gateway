import { z } from "zod";
import { ContactsContentSchema } from "./contacts-content.ts";
import { LocationContentSchema } from "./location-content.ts";
import { MessageContextSchema } from "./message-context.ts";
import { MessageReferenceSchema } from "./message-reference.ts";

export const QuotedTextContentSchema = z.strictObject({
  contentKind: z.literal("TEXT"),
  text: z.string(),
});

export const QuotedMediaContentSchema = z.strictObject({
  contentKind: z.enum(["IMAGE", "VIDEO", "AUDIO", "FILE", "STICKER"]),
  caption: z.string().optional(),
}).describe("Quoted media by kind and caption only: the gateway never downloads a quoted message's media.");

/** What a received message quotes, as the native quote carries it: one level, never the quote's own quote. */
export const QuotedContentSchema = z.discriminatedUnion("contentKind", [
  QuotedTextContentSchema,
  ContactsContentSchema,
  LocationContentSchema,
  QuotedMediaContentSchema,
]).describe(
  "The quoted content the sender's client sent with the quote. Clients can alter it; it is the quoting sender's, never the quoted author's.",
);

export type QuotedContent = z.infer<typeof QuotedContentSchema>;

export const QuotedMessageSchema = MessageReferenceSchema.extend({
  content: QuotedContentSchema.optional(),
});

export type QuotedMessage = z.infer<typeof QuotedMessageSchema>;

/** A received message's context: its quote also carries the quoted content when the native quote has it. */
export const InboundMessageContextSchema = MessageContextSchema.extend({
  quotedMessage: QuotedMessageSchema.optional(),
});

export type InboundMessageContext = z.infer<typeof InboundMessageContextSchema>;
