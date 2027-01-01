export class AccountOwnedError extends Error
{
  constructor()
  {
    super("Account is already owned");
    this.name = "AccountOwnedError";
  }
}
/** The account cannot send any more today; nothing was reserved or sent. */
export class DailyLimitReachedError extends Error
{
  constructor(readonly retryAt: Date)
  {
    super("Daily send limit reached");
    this.name = "DailyLimitReachedError";
  }
}
/** WhatsApp answers that the account does not take part in the group; nothing was sent to it. */
export class NotInGroupError extends Error
{
  constructor(options?: ErrorOptions)
  {
    super("Account does not take part in the group", options);
    this.name = "NotInGroupError";
  }
}
export class GatewayConflictError extends Error
{
  constructor(message: string)
  {
    super(message);
    this.name = "GatewayConflictError";
  }
}
/** The account still has events that were not copied to Redis; it can be removed once they are. */
export class GatewayEventsPendingError extends GatewayConflictError
{
  constructor()
  {
    super("Account has events not copied to Redis yet");
    this.name = "GatewayEventsPendingError";
  }
}
export class GatewayResourceUnavailableError extends Error
{
  constructor(message: string)
  {
    super(message);
    this.name = "GatewayResourceUnavailableError";
  }
}

/** The gateway stopped the account before the message was written. Its next owner can send it with the same key. */
export class SendInterruptedError extends Error
{
  constructor(options?: ErrorOptions)
  {
    super("Account stopped before the message left", options);
    this.name = "SendInterruptedError";
  }
}

export class UnpairedAccountRecoveryError extends Error
{
  constructor()
  {
    super("Unpaired account attempt requires a new desired revision");
    this.name = "UnpairedAccountRecoveryError";
  }
}

/** A SQLite authentication file that other users can read or write; it carries only the observed octal mode. */
export class PrivateFileRequiredError extends Error
{
  constructor(readonly fileMode: string)
  {
    super("SQLite authentication storage requires a private regular file (0600)");
    this.name = "PrivateFileRequiredError";
  }
}
