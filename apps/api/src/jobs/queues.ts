import type { PgBoss, Queue } from 'pg-boss';

export const ORDER_EXPIRE_QUEUE = 'order.expire';
export const ORDER_SWEEP_QUEUE = 'orders.sweep-expired';
export const IDEMPOTENCY_CLEANUP_QUEUE = 'idempotency.cleanup';
export const EMAIL_SEND_QUEUE = 'email.send';
export const EMAIL_DLQ = 'email.dlq';
export const REFUND_PROCESS_QUEUE = 'refund.process';
export const REFUND_DLQ = 'refund.dlq';

export interface OrderExpireJob {
  readonly orderId: string;
}

export interface RefundProcessJob {
  readonly refundId: string;
}

export interface EmailSendJob {
  readonly notificationId: string;
}

export interface EmailRetryOptions {
  readonly retryLimit: number;
  readonly retryDelaySeconds: number;
  readonly retryDelayMaxSeconds: number;
  /** A job active longer than this is treated as crashed and retried (by the pg-boss supervisor). */
  readonly expireInSeconds: number;
}

export const DEFAULT_EMAIL_RETRY: EmailRetryOptions = {
  retryLimit: 8,
  retryDelaySeconds: 5,
  retryDelayMaxSeconds: 900,
  expireInSeconds: 60,
};

/**
 * Queue definitions (docs/ARCHITECTURE.md, Jobs). Retry options live on the queue, not on each job.
 * Order matters: a dead-letter queue must exist before the queue that names it.
 * Short `expireInSeconds`: a job held by a crashed worker is failed (and retried) by the pg-boss
 * supervisor once it has been active this long. The supervisor checks every 60 s by default (see
 * boss.ts), so with defaults a crashed job is retried 60–120 s after it started (plus the retry
 * delay). Measured with short intervals in test/integration/email-smtp.test.ts.
 */
const queues = (email: EmailRetryOptions): readonly (readonly [string, Omit<Queue, 'name'>])[] => [
  [ORDER_EXPIRE_QUEUE, { retryLimit: 5, retryDelay: 10, retryBackoff: true, expireInSeconds: 60 }],
  [ORDER_SWEEP_QUEUE, { retryLimit: 0, expireInSeconds: 60 }],
  [IDEMPOTENCY_CLEANUP_QUEUE, { retryLimit: 0, expireInSeconds: 60 }],
  [EMAIL_DLQ, {}],
  // Refund retries: provider temporarily unavailable. Backoff from 10 s, capped at 5 min.
  // The DLQ handler retries too: it must ask the provider before declaring the refund failed.
  [
    REFUND_DLQ,
    { retryLimit: 10, retryDelay: 30, retryBackoff: true, retryDelayMax: 900, expireInSeconds: 60 },
  ],
  [
    REFUND_PROCESS_QUEUE,
    {
      retryLimit: 5,
      retryDelay: 10,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 60,
      deadLetter: REFUND_DLQ,
    },
  ],
  [
    EMAIL_SEND_QUEUE,
    {
      retryLimit: email.retryLimit,
      retryDelay: email.retryDelaySeconds,
      retryBackoff: true,
      retryDelayMax: email.retryDelayMaxSeconds,
      expireInSeconds: email.expireInSeconds,
      deadLetter: EMAIL_DLQ,
    },
  ],
];

/** Creates missing queues and brings existing ones to the current options. Idempotent. */
export async function ensureQueues(
  boss: PgBoss,
  email: EmailRetryOptions = DEFAULT_EMAIL_RETRY,
): Promise<void> {
  for (const [name, options] of queues(email)) {
    await boss.createQueue(name, options); // ON CONFLICT DO NOTHING inside pg-boss
    if (Object.keys(options).length > 0) await boss.updateQueue(name, options);
  }
}
