/**
 * Development-only tools, registered only when ENABLE_DEV_TOOLS=true (off by default; config
 * refuses to start with it in production). Lets a reviewer skip the 10-minute wait in manual
 * checks. No automated test of automatic expiry uses it.
 */
import { orderDetailSchema, orderIdParamsSchema } from '@fena/contracts';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { Database } from '../../db/client.js';
import { orders } from '../../db/schema.js';
import { getOrderDetail } from '../orders/order-queries.js';
import { expireOrder } from '../orders/transitions.js';

export const devRoutes =
  (db: Database): FastifyPluginAsyncZod =>
  (app) => {
    // Moves the deadline of an unpaid order to now, then runs the worker's expiry transition.
    app.post(
      '/dev/orders/:orderId/expire',
      { schema: { params: orderIdParamsSchema, response: { 200: orderDetailSchema } } },
      async (request) => {
        const { orderId } = request.params;
        await db.transaction(async (tx) => {
          await tx
            .update(orders)
            .set({ expiresAt: sql`clock_timestamp()` })
            .where(
              and(eq(orders.id, orderId), inArray(orders.paymentStatus, ['pending', 'failed'])),
            );
          await expireOrder(tx, orderId);
        });
        return getOrderDetail(db, orderId);
      },
    );
    return Promise.resolve();
  };
