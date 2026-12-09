import { productListSchema } from '@fena/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { Executor } from '../../db/client.js';
import { listProducts } from './catalog.js';

export const catalogRoutes =
  (db: Executor): FastifyPluginAsyncZod =>
  (app) => {
    app.get('/products', { schema: { response: { 200: productListSchema } } }, async () => ({
      products: await listProducts(db),
    }));
    return Promise.resolve();
  };
