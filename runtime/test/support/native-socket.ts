import type { USyncQuery, USyncQueryResult } from "baileys";
import type {
  AnyMessageContent,
  AuthenticationState,
  BinaryNode,
  MiscMessageGenerationOptions,
  WASocket,
} from "baileys";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import type { SocketConfiguration } from "../../src/infrastructure/baileys/baileys-connection.ts";
export interface SentNative
{
  readonly recipient: string;
  readonly content: AnyMessageContent;
  readonly options: MiscMessageGenerationOptions | undefined;
}
export type RegistrationQuery = (query: USyncQuery) => Promise<USyncQueryResult | undefined>;
export class NativeSocketFixture
{
  readonly events = new EventEmitter();
  readonly transport = new EventEmitter();
  readonly sent: SentNative[] = [];
  readonly acknowledged: BinaryNode[] = [];
  readonly authentication: AuthenticationState;
  registration: RegistrationQuery | undefined;
  /** The subject each group's metadata carries; a group not listed fails like an unknown group. */
  readonly groupSubjects = new Map<string, string>();
  readonly groupQueries: string[] = [];
  /** When set, a metadata query fails with it, as WhatsApp's refusal, a rate limit or a timeout does. */
  groupFailure: Error | undefined;
  /** The numbers a pairing code was requested for, and the code each request returns. */
  readonly pairingCodeRequests: string[] = [];
  pairingCode = "K7QX2M9P";
  /** When set, a code request fails with it, as WhatsApp's rate-overlimit or a timeout does. */
  pairingCodeFailure: Error | undefined;
  /** What Baileys asks WhatsApp before it writes a message: devices and keys. It can fail or never answer. */
  lookup: (() => Promise<void>) | undefined;
  /** What happens to the written message; it is in `sent` by then. */
  write: (() => Promise<void>) | undefined;
  /** Baileys prepares one message at a time, so a send waits for the one before it to end. */
  private turn: Promise<void> = Promise.resolve();
  loggedOut = false;
  closed = false;
  readonly socket: WASocket;
  constructor(configuration: SocketConfiguration)
  {
    this.authentication = configuration.auth;
    const fixture = this;
    this.socket = {
      ev: {
        on: (event: string, listener: (data: unknown) => void) =>
        {
          this.events.on(event, listener);
        },
      },
      ws: {
        get isClosed()
        {
          return fixture.closed;
        },
        on: (event: string, listener: (stanza: BinaryNode) => void) => this.transport.on(event, listener),
        once: (event: string, listener: () => void) => this.transport.once(event, listener),
        removeListener: (event: string, listener: () => void) =>
          this.transport.removeListener(event, listener),
        close: async () => this.close(),
      },
      end: () => this.close(),
      sendMessageAck: async (stanza: BinaryNode) =>
      {
        this.acknowledged.push(stanza);
      },
      sendPresenceUpdate: async () => undefined,
      onWhatsApp: async (...values: string[]) =>
        values.map(value => ({ exists: true, jid: `${value}@s.whatsapp.net` })),
      executeUSyncQuery: async (query: USyncQuery) =>
      {
        if (!this.registration) throw new Error("Contact query fixture is not configured");
        return this.registration(query);
      },
      groupMetadata: async (jid: string) =>
      {
        this.groupQueries.push(jid);
        if (this.groupFailure) throw this.groupFailure;
        const subject = this.groupSubjects.get(jid);
        if (subject === undefined) throw new Error("item-not-found");
        return { id: jid, subject, participants: [] };
      },
      groupFetchAllParticipating: async () =>
        Object.fromEntries(
          [...this.groupSubjects].map(([id, subject]) => [id, { id, subject, participants: [] }]),
        ),
      // Like Baileys, a code request names the number in the credentials before any pairing.
      requestPairingCode: async (phoneNumber: string) =>
      {
        this.pairingCodeRequests.push(phoneNumber);
        if (this.pairingCodeFailure) throw this.pairingCodeFailure;
        this.authentication.creds.pairingCode = this.pairingCode;
        this.authentication.creds.me = { id: `${phoneNumber}@s.whatsapp.net`, name: "~" };
        this.events.emit("creds.update", {});
        return this.pairingCode;
      },
      logout: async () =>
      {
        this.loggedOut = true;
        this.close();
        this.update("close", 401);
      },
      signalRepository: { lidMapping: { getPNForLID: async () => undefined } },
      sendMessage: async (
        recipient: string,
        content: AnyMessageContent,
        options?: MiscMessageGenerationOptions,
      ) =>
      {
        const sending = this.turn.then(async () =>
        {
          // Baileys reads its keys first, so what the send before left behind is settled by now.
          await setImmediate();
          // Like Baileys, a group send asks WhatsApp for the group unless the configuration already has it.
          if (recipient.endsWith("@g.us") && !await configuration.cachedGroupMetadata?.(recipient))
          {
            await this.socket.groupMetadata(recipient);
          }
          await this.lookup?.();
          options?.onDispatch?.();
          this.sent.push({ recipient, content, options });
          await this.write?.();
          return { key: { id: options?.messageId, remoteJid: recipient, fromMe: true } };
        });
        this.turn = sending.then(() => undefined, () => undefined);
        return sending;
      },
    } as unknown as WASocket;
  }
  close(): void
  {
    this.closed = true;
    this.transport.emit("close");
  }
  /** Completes pairing the way WhatsApp's pair-success does: a signed device identity and the paired number. */
  pair(id = "100@s.whatsapp.net"): void
  {
    this.authentication.creds.account = {};
    this.authentication.creds.me = { id };
    this.authentication.creds.registered = false;
    this.events.emit("creds.update", {});
  }
  update(connection: "open" | "close", code?: number): void
  {
    this.events.emit("connection.update", {
      connection,
      ...(code === undefined ? {} : { lastDisconnect: { error: { output: { statusCode: code } } } }),
    });
  }
}
