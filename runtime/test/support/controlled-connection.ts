import type {
  Account,
  ContactRegistration,
  GatewayGroupEntry,
  OutboundMessage,
} from "@digows/whatsapp-gateway-contracts";
import type { ConnectionEvents, WhatsAppConnection } from "../../src/domain/connection.ts";
import type { PreparedWhatsAppSend } from "../../src/domain/connection.ts";
import type { SendAttempt } from "../../src/domain/send-attempt.ts";
export class ControlledConnection implements WhatsAppConnection
{
  events!: ConnectionEvents;
  readonly sent: PreparedWhatsAppSend[] = [];
  readonly typing: boolean[] = [];
  failSend = false;
  readonly groupNames = new Map<string, string>();
  async start(_account: Account, events: ConnectionEvents): Promise<void>
  {
    this.events = events;
    await events.state("CONNECTED", "100@s.whatsapp.net");
  }
  async prepare(message: OutboundMessage, _index: number, id: string): Promise<PreparedWhatsAppSend>
  {
    return {
      recipientAddress: message.recipientAddress,
      content: { text: "text" in message ? message.text ?? "" : "fixture" },
      options: { messageId: id },
    };
  }
  async send(prepared: PreparedWhatsAppSend, attempt: SendAttempt): Promise<void>
  {
    attempt.dispatch();
    this.sent.push(prepared);
    if (this.failSend) throw new Error("Ambiguous transport timeout");
  }
  async lookupContactAddress(): Promise<ContactRegistration>
  {
    throw new Error("Registration fixture is not configured");
  }
  async readGroupName(chatAddress: string): Promise<string>
  {
    const name = this.groupNames.get(chatAddress);
    if (name === undefined) throw new Error("WhatsApp group is unknown");
    return name;
  }
  async listGroups(): Promise<readonly GatewayGroupEntry[]>
  {
    return [...this.groupNames].map(([chatAddress, name]) => ({ chatAddress, name }));
  }
  async presence(_chat: string, composing: boolean): Promise<void>
  {
    this.typing.push(composing);
  }
  unlinked = 0;
  unlink: () => Promise<"UNLINK_SENT" | "NOT_LINKED"> = async () =>
  {
    this.unlinked++;
    return "UNLINK_SENT";
  };
  async stop(): Promise<void>
  {}
}
