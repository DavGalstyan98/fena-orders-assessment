import { and, asc, inArray, lt, sql } from 'drizzle-orm';

import type { Database } from '../../db/client.js';
import { idempotencyKeys, orders } from '../../db/schema.js';
import { expireOrder } from './transitions.js';

export const SWEEP_BATCH_SIZE = 200;

/**
 * Recovery path for expiry: expires every overdue unpaid order, whether or not
 * its delayed job ran. Each order is expired in its own transaction (one order's locks at a
 * time); an order locked by a concurrent payment or expiry is skipped and picked up next run.
 * Returns the number of orders this run expired.
 */
export async function sweepExpiredOrders(db: Database): Promise<number> {
  let expired = 0;
  for (;;) {
    const due = await db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(
          inArray(orders.paymentStatus, ['pending', 'failed']),
          sql`${orders.expiresAt} <= clock_timestamp()`,
        ),
      )
      .orderBy(asc(orders.expiresAt))
      .limit(SWEEP_BATCH_SIZE);
    let progressed = 0;
    for (const { id } of due) {
      const done = await db.transaction(async (tx) => {
        const [free] = await tx
          .select({ id: orders.id })
          .from(orders)
          .where(sql`${orders.id} = ${id}`)
          .for('update', { skipLocked: true });
        return free ? expireOrder(tx, id) : false;
      });
      if (done) progressed++;
    }
    expired += progressed;
    // Stop when the batch was not full, or when nothing in it could be expired (all locked).
    if (due.length < SWEEP_BATCH_SIZE || progressed === 0) return expired;
  }
}

/** Idempotency keys are kept 24 h. Returns the number deleted. */
export async function deleteOldIdempotencyKeys(db: Database): Promise<number> {
  const deleted = await db
    .delete(idempotencyKeys)
    .where(lt(idempotencyKeys.createdAt, sql`now() - interval '24 hours'`))
    .returning({ key: idempotencyKeys.key });
  return deleted.length;
}
