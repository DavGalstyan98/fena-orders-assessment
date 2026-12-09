/**
 * Full refunds.
 *
 * Request (API, one transaction): lock the order; only a paid order with no refund in progress may
 * be refunded; the amount is the order's own paid total (its snapshot), never client input or
 * current prices; insert the refund and enqueue its job, or neither.
 *
 * Processing (worker): call the provider with the refund id as idempotency key, then record the
 * result in one transaction: refund succeeded + order refunded/refunded, or refund failed with the
 * order still paid. If the worker dies between the provider call and that commit, the retried job
 * calls the provider again with the same key, gets the recorded result, and records it: the money
 * moves once (tested).
 *
 * Lock order everywhere: order → refund (after the idempotency key, on the request path).
 * Refunds never restock inventory, reactivate the coupon or change customer counters (docs/DECISIONS.md, assumption 11).
 */
import { and, eq, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import type { PgBoss } from 'pg-boss';

import type { Database, Executor, Tx } from '../../db/client.js';
import { orders, refunds } from '../../db/schema.js';
import { DomainError } from '../../http/errors.js';
import { enqueue } from '../../jobs/enqueue.js';
import { REFUND_PROCESS_QUEUE, type RefundProcessJob } from '../../jobs/queues.js';
import {
  type ProviderRefundResult,
  ProviderUnavailableError,
  type RefundProvider,
} from './simulated-provider.js';

export async function requestRefund(
  tx: Tx,
  boss: PgBoss,
  orderId: string,
): Promise<{ refundId: string }> {
  const [order] = await tx
    .select({ paymentStatus: orders.paymentStatus, totalMinor: orders.totalMinor })
    .from(orders)
    .where(eq(orders.id, orderId))
    .for('update');
  if (!order) throw new DomainError(404, 'ORDER_NOT_FOUND', 'Order not found');
  switch (order.paymentStatus) {
    case 'refunded':
      throw new DomainError(409, 'ORDER_REFUNDED', 'This order has already been refunded');
    case 'pending':
    case 'failed':
    case 'expired':
      throw new DomainError(409, 'ORDER_NOT_PAID', 'Only a paid order can be refunded');
    case 'paid':
      break;
  }
  // Under the order lock, so no other request can insert one meanwhile. The partial unique index
  // (one requested/succeeded refund per order) is the backstop.
  const [inProgress] = await tx
    .select({ id: refunds.id })
    .from(refunds)
    .where(and(eq(refunds.orderId, orderId), eq(refunds.status, 'requested')));
  if (inProgress) {
    throw new DomainError(
      409,
      'REFUND_ALREADY_REQUESTED',
      'A refund for this order is in progress',
    );
  }

  const [refund] = await tx
    .insert(refunds)
    .values({ orderId, amountMinor: order.totalMinor })
    .returning({ id: refunds.id });
  if (!refund) throw new Error('refund insert returned no row');
  const job: RefundProcessJob = { refundId: refund.id };
  await enqueue(boss, tx, REFUND_PROCESS_QUEUE, job);
  return { refundId: refund.id };
}

async function loadRefund(db: Executor, refundId: string) {
  const [refund] = await db
    .select({
      id: refunds.id,
      orderId: refunds.orderId,
      status: refunds.status,
      amountMinor: refunds.amountMinor,
      currency: orders.currency,
    })
    .from(refunds)
    .innerJoin(orders, eq(orders.id, refunds.orderId))
    .where(eq(refunds.id, refundId));
  return refund;
}

/**
 * Records a provider result. Returns false if the refund was no longer `requested` (a duplicate
 * job got there first). Order and refund change together or not at all.
 */
export async function recordProviderResult(
  tx: Tx,
  refundId: string,
  orderId: string,
  result: ProviderRefundResult,
  log: Logger,
): Promise<boolean> {
  await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).for('update');
  const [refund] = await tx
    .select({ status: refunds.status })
    .from(refunds)
    .where(eq(refunds.id, refundId))
    .for('update');
  if (refund?.status !== 'requested') {
    // Invariant alarm. A refund only becomes failed once the provider's outcome for its key is
    // final and not a success (declined, or voided by cancel()), so this cannot happen.
    if (refund?.status === 'failed' && result.outcome === 'succeeded') {
      log.error({ refundId, orderId }, 'provider refunded a refund recorded as failed');
    }
    return false;
  }

  if (result.outcome !== 'succeeded') {
    await tx
      .update(refunds)
      .set({
        status: 'failed',
        failureReason: result.outcome === 'declined' ? 'provider_declined' : 'provider_unavailable',
        attempts: sql`${refunds.attempts} + 1`,
        completedAt: sql`clock_timestamp()`,
      })
      .where(eq(refunds.id, refundId));
    return true;
  }

  await tx
    .update(refunds)
    .set({
      status: 'succeeded',
      attempts: sql`${refunds.attempts} + 1`,
      completedAt: sql`clock_timestamp()`,
    })
    .where(eq(refunds.id, refundId));
  const [refunded] = await tx
    .update(orders)
    .set({
      orderStatus: 'refunded',
      paymentStatus: 'refunded',
      refundedAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, 'paid')))
    .returning({ id: orders.id });
  // A requested refund exists only for a paid order and nothing else changes a paid order, so
  // this cannot happen; if it ever does, roll back rather than record an inconsistent state.
  if (!refunded) throw new Error(`order ${orderId} not paid while refund ${refundId} requested`);
  return true;
}

export type ProcessOutcome = ProviderRefundResult['outcome'] | 'not_requested' | 'not_found';

/** Worker step. Throws on a temporary provider failure (after counting it) so pg-boss retries. */
export async function processRefund(
  db: Database,
  provider: RefundProvider,
  refundId: string,
  log: Logger,
): Promise<ProcessOutcome> {
  const refund = await loadRefund(db, refundId);
  if (!refund) return 'not_found';
  if (refund.status !== 'requested') return 'not_requested';

  let result: ProviderRefundResult;
  try {
    result = await provider.refund({
      idempotencyKey: refund.id,
      amountMinor: refund.amountMinor,
      currency: refund.currency,
    });
  } catch (error: unknown) {
    await db
      .update(refunds)
      .set({ attempts: sql`${refunds.attempts} + 1` })
      .where(and(eq(refunds.id, refundId), eq(refunds.status, 'requested')));
    const temporary = error instanceof ProviderUnavailableError;
    log.warn({ refundId, orderId: refund.orderId, temporary }, 'refund provider call failed');
    throw error;
  }

  const recorded = await db.transaction((tx) =>
    recordProviderResult(tx, refund.id, refund.orderId, result, log),
  );
  if (!recorded) return 'not_requested';
  log.info({ refundId, orderId: refund.orderId, outcome: result.outcome }, 'refund processed');
  return result.outcome;
}

/**
 * Dead-letter handler: retries exhausted, so the provider outcome is unknown. "No record yet" is
 * not proof of failure: a call may still be in flight. So the handler first voids the key at the
 * provider (cancel()); from then on no call with this key can refund, and the provider returns the
 * one final outcome:
 * - `cancelled`: nothing was refunded and nothing can be: the refund becomes `failed`
 *   (`provider_unavailable`) and the customer may request a new one (with a new key);
 * - `succeeded` / `declined`: an earlier or in-flight call won; that result is recorded.
 * If the provider is unreachable, cancel() throws, the DLQ job retries, and the refund stays
 * `requested`, which blocks a new refund request until the outcome is known (alert in production).
 * Recording is guarded by the refund's status, so running this again (or alongside the worker) is
 * harmless.
 */
export async function resolveExhaustedRefund(
  db: Database,
  provider: RefundProvider,
  refundId: string,
  log: Logger,
): Promise<ProviderRefundResult['outcome'] | 'not_requested'> {
  const refund = await loadRefund(db, refundId);
  if (refund?.status !== 'requested') return 'not_requested';
  const final = await provider.cancel({
    idempotencyKey: refund.id,
    amountMinor: refund.amountMinor,
    currency: refund.currency,
  });
  const recorded = await db.transaction((tx) =>
    recordProviderResult(tx, refund.id, refund.orderId, final, log),
  );
  if (!recorded) return 'not_requested';
  const level = final.outcome === 'succeeded' ? 'info' : 'error';
  log[level](
    { refundId, orderId: refund.orderId, outcome: final.outcome },
    'exhausted refund resolved',
  );
  return final.outcome;
}

export async function getRefund(db: Executor, refundId: string) {
  const [refund] = await db.select().from(refunds).where(eq(refunds.id, refundId));
  if (!refund) throw new Error(`refund ${refundId} not found`);
  return {
    id: refund.id,
    status: refund.status,
    amountMinor: refund.amountMinor,
    failureReason: refund.failureReason,
    createdAt: refund.createdAt.toISOString(),
    completedAt: refund.completedAt?.toISOString() ?? null,
  };
}
