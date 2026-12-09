import {
  IDEMPOTENT_REPLAYED_HEADER,
  idempotencyHeadersSchema,
  orderDetailSchema,
  orderIdParamsSchema,
  orderSearchRequestSchema,
  orderSearchResponseSchema,
  paymentAttemptRequestSchema,
  paymentAttemptResponseSchema,
  refundRequestSchema,
  refundResponseSchema,
  quoteRequestSchema,
} from '@fena/contracts';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';

import type { Database, Executor } from '../../db/client.js';
import { paymentAttempts } from '../../db/schema.js';
import { DomainError } from '../../http/errors.js';
import { runIdempotent } from '../../http/idempotency.js';
import { getRefund, requestRefund } from '../refunds/refunds.js';
import { createOrder } from './create-order.js';
import { getOrderDetail, searchOrders } from './order-queries.js';
import { attemptPayment, expireOrder } from './transitions.js';

const READ_SNAPSHOT = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

const createdOrderRef = z.object({ orderId: z.uuid() });
const paymentRef = z.object({ attemptId: z.uuid() });
const refundRef = z.object({ refundId: z.uuid() });

async function getAttempt(db: Executor, attemptId: string) {
  const [attempt] = await db
    .select()
    .from(paymentAttempts)
    .where(eq(paymentAttempts.id, attemptId));
  if (!attempt) throw new Error(`payment attempt ${attemptId} not found`);
  return {
    id: attempt.id,
    outcome: attempt.outcome,
    failureReason: attempt.failureReason,
    amountMinor: attempt.amountMinor,
    createdAt: attempt.createdAt.toISOString(),
  };
}

export const orderRoutes =
  (db: Database, boss: PgBoss): FastifyPluginAsyncZod =>
  (app) => {
    // Responses always describe the order as it is now (also on replay), see idempotency.ts.
    app.post(
      '/orders',
      {
        schema: {
          headers: idempotencyHeadersSchema,
          body: quoteRequestSchema,
          response: { 201: orderDetailSchema },
        },
      },
      async (request, reply) => {
        const result = await runIdempotent(
          db,
          {
            scope: 'POST /api/orders',
            key: request.headers['idempotency-key'],
            payload: request.body,
          },
          async (tx) => ({ status: 201, body: await createOrder(tx, boss, request.body) }),
          (stored) => createdOrderRef.parse(stored),
        );
        if (result.replayed) void reply.header(IDEMPOTENT_REPLAYED_HEADER, 'true');
        const order = await db.transaction(
          (tx) => getOrderDetail(tx, result.body.orderId),
          READ_SNAPSHOT,
        );
        return reply.code(201).send(order);
      },
    );

    app.post(
      '/orders/:orderId/payment-attempts',
      {
        schema: {
          headers: idempotencyHeadersSchema,
          params: orderIdParamsSchema,
          body: paymentAttemptRequestSchema,
          response: { 201: paymentAttemptResponseSchema },
        },
      },
      async (request, reply) => {
        const { orderId } = request.params;
        let result;
        try {
          result = await runIdempotent(
            db,
            {
              scope: `POST /api/orders/${orderId}/payment-attempts`,
              key: request.headers['idempotency-key'],
              payload: request.body,
            },
            async (tx) => ({
              status: 201,
              body: await attemptPayment(tx, boss, orderId, request.body),
            }),
            (stored) => paymentRef.parse(stored),
          );
        } catch (error: unknown) {
          if (error instanceof DomainError && error.code === 'ORDER_EXPIRED') {
            // Past the deadline but not yet expired by the worker: expire it now, with the
            // same transition the worker uses, then report the rejection.
            await db.transaction((tx) => expireOrder(tx, orderId));
          }
          throw error;
        }
        if (result.replayed) void reply.header(IDEMPOTENT_REPLAYED_HEADER, 'true');
        const body = await db.transaction(
          async (tx) => ({
            attempt: await getAttempt(tx, result.body.attemptId),
            order: await getOrderDetail(tx, orderId),
          }),
          READ_SNAPSHOT,
        );
        return reply.code(201).send(body);
      },
    );

    // Full refund of a paid order. No body fields: the amount is the order's paid total.
    // 202: the provider call happens in the worker; poll the order for the outcome.
    app.post(
      '/orders/:orderId/refunds',
      {
        schema: {
          headers: idempotencyHeadersSchema,
          params: orderIdParamsSchema,
          body: refundRequestSchema,
          response: { 202: refundResponseSchema },
        },
      },
      async (request, reply) => {
        const { orderId } = request.params;
        const result = await runIdempotent(
          db,
          {
            scope: `POST /api/orders/${orderId}/refunds`,
            key: request.headers['idempotency-key'],
            payload: request.body ?? {},
          },
          async (tx) => ({ status: 202, body: await requestRefund(tx, boss, orderId) }),
          (stored) => refundRef.parse(stored),
        );
        if (result.replayed) void reply.header(IDEMPOTENT_REPLAYED_HEADER, 'true');
        const body = await db.transaction(
          async (tx) => ({
            refund: await getRefund(tx, result.body.refundId),
            order: await getOrderDetail(tx, orderId),
          }),
          READ_SNAPSHOT,
        );
        return reply.code(202).send(body);
      },
    );

    // Email lookup is not authentication: anyone who knows an email can list its orders.
    // The summary is kept minimal (no name, address or email). See SECURITY.md.
    app.post(
      '/orders/search',
      { schema: { body: orderSearchRequestSchema, response: { 200: orderSearchResponseSchema } } },
      (request) => db.transaction((tx) => searchOrders(tx, request.body), READ_SNAPSHOT),
    );

    app.get(
      '/orders/:orderId',
      { schema: { params: orderIdParamsSchema, response: { 200: orderDetailSchema } } },
      (request) =>
        db.transaction((tx) => getOrderDetail(tx, request.params.orderId), READ_SNAPSHOT),
    );
    return Promise.resolve();
  };
