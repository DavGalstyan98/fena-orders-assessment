import { quoteRequestSchema, quoteResponseSchema } from '@fena/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { Database } from '../../db/client.js';
import { buildQuote, loadQuoteContext } from './quote.js';

export const quoteRoutes =
  (db: Database): FastifyPluginAsyncZod =>
  (app) => {
    // POST because the body carries an email address, which must not appear in URLs or logs.
    app.post(
      '/quotes',
      { schema: { body: quoteRequestSchema, response: { 200: quoteResponseSchema } } },
      async (request) => {
        // One read-only snapshot so customer, products and coupon are mutually consistent.
        const context = await db.transaction((tx) => loadQuoteContext(tx, request.body), {
          isolationLevel: 'repeatable read',
          accessMode: 'read only',
        });
        return buildQuote(context, request.body);
      },
    );
    return Promise.resolve();
  };
