import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { PgBoss } from 'pg-boss';
import type pg from 'pg';

import type { Config } from './config.js';
import type { Database } from './db/client.js';
import { registerErrorHandling } from './http/errors.js';
import { registerHealthRoutes } from './http/health.js';
import { catalogRoutes } from './modules/catalog/routes.js';
import { devRoutes } from './modules/dev/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { quoteRoutes } from './modules/quotes/routes.js';

export type AppConfig = Pick<
  Config,
  'LOG_LEVEL' | 'ENABLE_DEV_TOOLS' | 'RATE_LIMIT_MAX' | 'RATE_LIMIT_WINDOW_SECONDS'
>;

export interface AppDependencies {
  readonly config: AppConfig;
  readonly pool: pg.Pool;
  readonly db: Database;
  /** Producer-only pg-boss instance, used to enqueue jobs inside business transactions. */
  readonly boss: PgBoss;
}

/** Log paths that may carry personal data or credentials (see SECURITY.md). */
export const REDACTED_LOG_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.body',
  'email',
  '*.email',
  'customerEmail',
  '*.customerEmail',
];

export function buildApp({ config, pool, db, boss }: AppDependencies): FastifyInstance {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      redact: { paths: REDACTED_LOG_PATHS, censor: '[redacted]' },
    },
    bodyLimit: 64 * 1024,
    // Behind a load balancer in production; trust its X-Forwarded-* headers there only.
    trustProxy: false,
  }).withTypeProvider<ZodTypeProvider>();

  // Requests are validated and responses serialised through the shared Zod contracts; response
  // schemas strip any field they do not declare, so internal columns cannot leak.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);

  // Health checks stay outside the rate-limited scope (load balancers poll them).
  registerHealthRoutes(app, pool);

  void app.register(
    async (api) => {
      // In-memory, per instance, keyed by client IP: see SECURITY.md for its limits.
      await api.register(rateLimit, {
        max: config.RATE_LIMIT_MAX,
        timeWindow: config.RATE_LIMIT_WINDOW_SECONDS * 1000,
      });
      await api.register(catalogRoutes(db));
      await api.register(quoteRoutes(db));
      await api.register(orderRoutes(db, boss));
      if (config.ENABLE_DEV_TOOLS) await api.register(devRoutes(db));
    },
    { prefix: '/api' },
  );
  return app;
}
