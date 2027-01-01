// WhatsApp's side is a ledger in Redis, so that a message sent by two gateways shows up twice.
import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "redis";
const number = process.env.FAKE_NUMBER;
export class BaileysConnection
{
  constructor(_store, lease)
  {
    this.lease = lease;
    this.stopped = false;
  }
  async start(account, events)
  {
    this.scope = { workspaceId: account.workspaceId, accountId: account.accountId };
    this.redis = createClient({ url: process.env.FAKE_WHATSAPP_URL });
    this.redis.on("error", () => undefined);
    await this.redis.connect();
    await this.redis.rPush(
      "wa:sessions",
      JSON.stringify({ gateway: hostname(), at: Date.now(), generation: this.lease.generation }),
    );
    await events.state("CONNECTED", `${number}@s.whatsapp.net`);
    this.loop = this.receive(events).catch(() => undefined);
  }
  async receive(events)
  {
    while (!this.stopped)
    {
      const next = await this.redis.lIndex("wa:inbox", 0);
      if (next === null)
      {
        await delay(20);
        continue;
      }
      const message = JSON.parse(next);
      // As WhatsApp does, what was not acknowledged is delivered again.
      await events.received(message, JSON.stringify({ key: { id: message.channelMessageId } }));
      await this.redis.lPop("wa:inbox");
    }
  }
  async prepare(message, _index, id)
  {
    return {
      recipientAddress: message.recipientAddress,
      content: { text: message.text },
      options: { messageId: id },
    };
  }
  async send(prepared, attempt)
  {
    await delay(20);
    // The check can hold one send here, as when WhatsApp does not answer with devices and keys.
    if (await this.redis.getDel("wa:hold"))
    {
      await this.redis.rPush("wa:held", prepared.content.text);
      while (!this.stopped) await delay(20);
    }
    // As in Baileys, a stop ends the send before it says it is writing.
    if (this.stopped) throw new Error("WhatsApp send interrupted");
    attempt.dispatch();
    await this.redis.rPush(
      "wa:sent",
      JSON.stringify({
        gateway: hostname(),
        id: prepared.options.messageId,
        text: prepared.content.text,
        at: Date.now(),
      }),
    );
    await delay(20);
  }
  async lookupContactAddress(address)
  {
    return { ...this.scope, address, status: "REGISTERED", resolvedAddress: address };
  }
  async readGroupName(chat)
  {
    return `Group ${chat} by ${hostname()}`;
  }
  async listGroups()
  {
    return [{ chatAddress: "120363000000000001@g.us", name: `Listed by ${hostname()}` }];
  }
  async presence()
  {}
  async unlink()
  {
    return "UNLINK_SENT";
  }
  async stop()
  {
    this.stopped = true;
    if (this.redis?.isOpen)
    {
      await this.loop;
      await this.redis.close().catch(() => undefined);
    }
  }
}
