import type { FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterEach, describe, expect, inject, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { createBoss } from '../../src/jobs/boss.js';
import { TEST_APP_CONFIG } from '../helpers/app.js';

const apps: FastifyInstance[] = [];
const pools: pg.Pool[] = [];

function appWithPool(pool: pg.Pool): FastifyInstance {
  pools.push(pool);
  // Health never touches the queue; the boss is created but not started.
  const boss = createBoss({
    connectionString: 'postgres://unused@127.0.0.1:1/none',
    role: 'producer',
    onError: () => undefined,
  });
  const app = buildApp({
    config: TEST_APP_CONFIG,
    pool,
    db: drizzle({ client: pool }),
    boss,
  });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

describe('health endpoints', () => {
  it('reports live and ready when the database is reachable', async () => {
    const app = appWithPool(new pg.Pool({ connectionString: inject('adminDatabaseUrl') }));

    const live = await app.inject({ method: 'GET', url: '/health/live' });
    const ready = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(live.statusCode).toBe(200);
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: 'ok' });
  });

  it('stays live but reports not-ready (503) when the database is unreachable', async () => {
    // Port 1 on loopback: connection refused immediately, no timeout wait.
    const app = appWithPool(
      new pg.Pool({
        connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none',
        connectionTimeoutMillis: 2_000,
      }),
    );

    const live = await app.inject({ method: 'GET', url: '/health/live' });
    const ready = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(live.statusCode).toBe(200);
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ status: 'unavailable' });
  });
});
