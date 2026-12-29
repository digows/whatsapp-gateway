/** Raised where a message would leave after the gateway already gave up on it. */
export class SendCancelledError extends Error
{
  override readonly name = "SendCancelledError";
  constructor()
  {
    super("WhatsApp send was cancelled before it left");
  }
}

/**
 * One try at handing a message to WhatsApp. Before the message is written, Baileys asks WhatsApp for devices and keys,
 * and any of that can fail or never answer. The attempt settles once whether the message left or was cancelled: once it
 * left it cannot be cancelled, and once cancelled it cannot leave, however late the answer comes.
 */
export class SendAttempt
{
  private state: "PREPARING" | "DISPATCHED" | "CANCELLED" = "PREPARING";
  /** Called right before the message is written. */
  dispatch(): void
  {
    if (this.state === "CANCELLED") throw new SendCancelledError();
    this.state = "DISPATCHED";
  }
  /** Whether the message is now sure not to leave. */
  cancel(): boolean
  {
    if (this.state === "DISPATCHED") return false;
    this.state = "CANCELLED";
    return true;
  }
}
