/**
 * Sends one notification (order confirmation). Runs in the worker, never in the payment path:
 * payment only inserts the notification row and enqueues the job (transitions.ts).
 *
 * Delivery is at-least-once, not exactly-once. The notification row is locked for the duration of
 * the send and marked `sent` in the same transaction, so concurrent or duplicate jobs cannot both
 * send. But if the process dies (or the commit fails) after the SMTP server accepted the message
 * and before `sent` is committed, the job is retried and the customer gets the email twice. SMTP
 * offers no way to close that window; the stable Message-ID lets mail clients and support
 * recognise the duplicate.
 *
 * Only this table is written: an email failure never changes the order or its payment.
 */
import { eq, sql } from 'drizzle-orm';
import type { Logger } from 'pino';

import type { Database } from '../../db/client.js';
import { notifications } from '../../db/schema.js';
import { loadConfirmationSnapshot, renderConfirmationEmail } from './confirmation-email.js';
import type { Mailer } from './mailer.js';

export const MESSAGE_ID_DOMAIN = 'fena-orders.local';

const EMAIL_PATTERN = /[^\s<>"'@]+@[^\s<>"'@]+/g;

/** Error text safe to log and store: email addresses removed, length bounded. */
export function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? `${error.code}: `
      : '';
  return (code + raw).replace(EMAIL_PATTERN, '[email]').slice(0, 500);
}

export type SendOutcome = 'sent' | 'already_sent' | 'not_found';

export class NotificationBusyError extends Error {
  constructor() {
    super('notification is being sent by another job; will retry');
  }
}

/**
 * Throws after recording an SMTP failure, or when another job holds the notification, so pg-boss
 * retries the job with backoff. The row lock is held during the SMTP exchange, bounded by the SMTP
 * timeouts; holding it is what stops two jobs sending the same email concurrently.
 */
export async function sendNotification(
  db: Database,
  mailer: Mailer,
  notificationId: string,
  log: Logger,
): Promise<SendOutcome> {
  const result = await db.transaction(
    async (tx): Promise<SendOutcome | 'busy' | { failed: string }> => {
      const [notification] = await tx
        .select()
        .from(notifications)
        .where(eq(notifications.id, notificationId))
        // Another job is sending this notification right now (e.g. a duplicate, or a retry of a send
        // that outlived its job expiry). Don't send in parallel; retry later, when it will be sent.
        .for('update', { skipLocked: true });
      if (!notification) {
        const [exists] = await tx
          .select({ id: notifications.id })
          .from(notifications)
          .where(eq(notifications.id, notificationId));
        return exists ? 'busy' : 'not_found';
      }
      if (notification.status === 'sent') return 'already_sent';

      const attempt = notification.attempts + 1;
      try {
        const snapshot = await loadConfirmationSnapshot(tx, notification.orderId);
        const email = renderConfirmationEmail(snapshot);
        await mailer.send({
          to: snapshot.customerEmail,
          ...email,
          messageId: `<order-confirmation.${notification.id}@${MESSAGE_ID_DOMAIN}>`,
        });
      } catch (error: unknown) {
        const message = safeErrorMessage(error);
        await tx
          .update(notifications)
          .set({
            status: 'retrying',
            attempts: attempt,
            lastError: message,
            updatedAt: sql`now()`,
          })
          .where(eq(notifications.id, notificationId));
        log.warn(
          { notificationId, orderId: notification.orderId, attempt, error: message },
          'confirmation email attempt failed',
        );
        return { failed: message }; // committed, then rethrown below so pg-boss retries
      }

      await tx
        .update(notifications)
        .set({
          status: 'sent',
          attempts: attempt,
          sentAt: sql`now()`,
          lastError: null,
          updatedAt: sql`now()`,
        })
        .where(eq(notifications.id, notificationId));
      log.info(
        { notificationId, orderId: notification.orderId, attempt },
        'confirmation email sent',
      );
      return 'sent';
    },
  );
  if (typeof result === 'object') throw new Error(`email delivery failed: ${result.failed}`);
  if (result === 'busy') throw new NotificationBusyError();
  return result;
}

/** Dead-letter handler: retries exhausted. Visible as `failed` on the order page. */
export async function markNotificationFailed(
  db: Database,
  notificationId: string,
  log: Logger,
): Promise<boolean> {
  const updated = await db
    .update(notifications)
    .set({ status: 'failed', updatedAt: sql`now()` })
    .where(sql`${notifications.id} = ${notificationId} AND ${notifications.status} <> 'sent'`)
    .returning({ id: notifications.id });
  if (updated.length > 0) {
    log.error({ notificationId }, 'confirmation email failed permanently after all retries');
  }
  return updated.length > 0;
}
