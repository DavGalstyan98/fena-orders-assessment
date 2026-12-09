import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

/**
 * Liveness: the process can serve HTTP. Readiness: it can reach the database.
 * Load balancers route only to ready instances, so a DB outage yields 503s
 * instead of half-processed requests.
 */
export function registerHealthRoutes(app: FastifyInstance, pool: pg.Pool): void {
  app.get('/health/live', () => ({ status: 'ok' }));

  app.get('/health/ready', async (request, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok' };
    } catch (error: unknown) {
      request.log.warn({ err: error }, 'readiness check failed: database unreachable');
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
}
