import type { Logger } from 'pino';
import type { PgBoss } from 'pg-boss';

import type { Database } from '../db/client.js';
import type { Mailer } from '../modules/notifications/mailer.js';
import {
  markNotificationFailed,
  sendNotification,
} from '../modules/notifications/send-notification.js';
import { processRefund, resolveExhaustedRefund } from '../modules/refunds/refunds.js';
import {
  createSimulatedRefundProvider,
  type RefundProvider,
} from '../modules/refunds/simulated-provider.js';
import { deleteOldIdempotencyKeys, sweepExpiredOrders } from '../modules/orders/sweeper.js';
import { expireOrder } from '../modules/orders/transitions.js';
import {
  EMAIL_DLQ,
  EMAIL_SEND_QUEUE,
  REFUND_DLQ,
  REFUND_PROCESS_QUEUE,
  type RefundProcessJob,
  type EmailRetryOptions,
  type EmailSendJob,
  ensureQueues,
  IDEMPOTENCY_CLEANUP_QUEUE,
  ORDER_EXPIRE_QUEUE,
  ORDER_SWEEP_QUEUE,
  type OrderExpireJob,
} from './queues.js';

export interface WorkerOptions {
  readonly db: Database;
  /** A started, full pg-boss instance (role 'worker'). */
  readonly boss: PgBoss;
  readonly log: Logger;
  readonly mailer: Mailer;
  readonly emailRetry?: EmailRetryOptions;
  /** Default: the simulated provider, always succeeding. Tests inject failures. */
  readonly refundProvider?: RefundProvider;
  /** How often idle workers poll for due jobs. */
  readonly pollingIntervalSeconds?: number;
}

/**
 * Registers the job handlers and schedules. Every handler is idempotent, so at-least-once
 * delivery (retries, a job re-delivered after a crash, duplicate jobs) has no double effect.
 * Expiry is driven only by the database: no browser or HTTP request is involved.
 */
export async function startWorker({
  db,
  boss,
  log,
  mailer,
  emailRetry,
  refundProvider = createSimulatedRefundProvider(db),
  pollingIntervalSeconds = 2,
}: WorkerOptions): Promise<void> {
  await ensureQueues(boss, emailRetry);

  await boss.work<OrderExpireJob>(ORDER_EXPIRE_QUEUE, { pollingIntervalSeconds }, async (jobs) => {
    for (const job of jobs) {
      const expired = await db.transaction((tx) => expireOrder(tx, job.data.orderId));
      // false = already paid/expired (or not yet due; the sweeper covers that): nothing to do.
      log.info({ orderId: job.data.orderId, expired }, 'order.expire handled');
    }
  });

  await boss.work(ORDER_SWEEP_QUEUE, { pollingIntervalSeconds }, async () => {
    const expired = await sweepExpiredOrders(db);
    if (expired > 0)
      log.warn({ expired }, 'sweeper expired overdue orders (expiry jobs late or lost)');
  });

  await boss.work(IDEMPOTENCY_CLEANUP_QUEUE, { pollingIntervalSeconds }, async () => {
    const deleted = await deleteOldIdempotencyKeys(db);
    log.info({ deleted }, 'idempotency keys cleaned up');
  });

  // A failed send throws, so pg-boss schedules the next attempt with exponential backoff.
  // One send at a time per worker process (pg-boss defaults, stated explicitly): each send holds a
  // DB connection and row lock for up to SMTP_SEND_DEADLINE_MS, so N worker processes hold at most
  // N connections for email. Raise only together with the DB pool size.
  await boss.work<EmailSendJob>(
    EMAIL_SEND_QUEUE,
    { pollingIntervalSeconds, batchSize: 1, localConcurrency: 1 },
    async (jobs) => {
      for (const job of jobs) {
        await sendNotification(db, mailer, job.data.notificationId, log);
      }
    },
  );

  // Retries exhausted: pg-boss moves the job here; the failure becomes visible on the order.
  await boss.work<EmailSendJob>(EMAIL_DLQ, { pollingIntervalSeconds }, async (jobs) => {
    for (const job of jobs) {
      await markNotificationFailed(db, job.data.notificationId, log);
    }
  });

  // Temporary provider failures throw, so pg-boss retries with backoff; declines are final.
  await boss.work<RefundProcessJob>(
    REFUND_PROCESS_QUEUE,
    { pollingIntervalSeconds },
    async (jobs) => {
      for (const job of jobs) {
        await processRefund(db, refundProvider, job.data.refundId, log);
      }
    },
  );
  await boss.work<RefundProcessJob>(REFUND_DLQ, { pollingIntervalSeconds }, async (jobs) => {
    for (const job of jobs) {
      await resolveExhaustedRefund(db, refundProvider, job.data.refundId, log);
    }
  });

  // pg-boss runs each schedule once per minute cluster-wide, however many workers run.
  await boss.schedule(ORDER_SWEEP_QUEUE, '* * * * *');
  await boss.schedule(IDEMPOTENCY_CLEANUP_QUEUE, '0 * * * *');
}
