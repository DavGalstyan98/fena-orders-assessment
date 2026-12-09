import type { OrderDetail } from '@fena/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTestApp, type TestApp } from '../helpers/app.js';
import { counters, mug, payOrder, placeOrder, stockOf } from '../helpers/orders.js';

describe('dev-only expire endpoint', () => {
  let off: TestApp;
  let on: TestApp;
  beforeAll(async () => {
    [off, on] = await Promise.all([startTestApp(), startTestApp({ ENABLE_DEV_TOOLS: true })]);
  });
  afterAll(async () => {
    await Promise.all([off.close(), on.close()]);
  });

  it('does not exist unless ENABLE_DEV_TOOLS is true (the default is false)', async () => {
    const order = (
      await placeOrder(off.app, { email: 'ben@example.com', items: mug(1) })
    ).json<OrderDetail>();
    const response = await off.app.inject({
      method: 'POST',
      url: `/api/dev/orders/${order.id}/expire`,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('expires an unpaid order now through the same transition as the worker', async () => {
    const stock = await stockOf(on.database.pool, 'prd_008');
    const before = await counters(on.database.pool, 'cus_003');
    const order = (
      await placeOrder(on.app, { email: 'ben@example.com', items: mug(2) })
    ).json<OrderDetail>();
    const response = await on.app.inject({
      method: 'POST',
      url: `/api/dev/orders/${order.id}/expire`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<OrderDetail>()).toMatchObject({
      orderStatus: 'cancelled',
      paymentStatus: 'expired',
      availableActions: [],
    });
    expect(await stockOf(on.database.pool, 'prd_008')).toBe(stock);
    expect(await counters(on.database.pool, 'cus_003')).toEqual({
      ...before,
      abandoned: before.abandoned + 1,
    });
  });

  it('leaves a paid order alone', async () => {
    const order = (
      await placeOrder(on.app, { email: 'ben@example.com', items: mug(1) })
    ).json<OrderDetail>();
    await payOrder(on.app, order.id);
    const response = await on.app.inject({
      method: 'POST',
      url: `/api/dev/orders/${order.id}/expire`,
    });
    expect(response.json<OrderDetail>().paymentStatus).toBe('paid');
  });
});

describe('rate limiting', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await startTestApp({ RATE_LIMIT_MAX: 3 });
  });
  afterAll(() => t.close());

  it('answers 429 problem+json with Retry-After once a client exceeds the limit; health is exempt', async () => {
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      statuses.push((await t.app.inject({ method: 'GET', url: '/api/products' })).statusCode);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    const limited = await t.app.inject({ method: 'POST', url: '/api/quotes', payload: {} });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['content-type']).toContain('application/problem+json');
    expect(limited.headers['retry-after']).toBeDefined();
    expect(limited.json()).toMatchObject({ status: 429, code: 'RATE_LIMITED' });

    for (let i = 0; i < 5; i++) {
      expect((await t.app.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
    }
  });
});
