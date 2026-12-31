import type { WASocket } from "baileys";
import type { Logger } from "pino";
import { describeWhatsAppError } from "../../domain/error-details.ts";

/**
 * Acknowledges the contacts' status updates that WhatsApp delivers as `<status>` stanzas, which this Baileys version
 * does not handle. Left unacknowledged, WhatsApp closes the connection 50 minutes later and can hold back the messages
 * behind them. The gateway has no use for a status, so it is neither decrypted nor kept. Returns how many the socket
 * has acknowledged.
 */
export function acknowledgeStatuses(
  socket: Pick<WASocket, "ws" | "sendMessageAck">,
  logger: Logger,
): () => number
{
  let acknowledged = 0;
  socket.ws.on("CB:status", (status: Parameters<WASocket["sendMessageAck"]>[0]) =>
  {
    void socket.sendMessageAck(status).then(
      () =>
      {
        acknowledged++;
        if (acknowledged === 1) logger.info({ event: "status_acknowledgement_started" });
      },
      (error: unknown) =>
        logger.warn({ event: "status_acknowledgement_failed", failure: describeWhatsAppError(error) }),
    );
  });
  return () => acknowledged;
}
