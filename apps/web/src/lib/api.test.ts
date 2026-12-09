import { afterEach, describe, expect, it, vi } from 'vitest';

import { api, ApiError, serverNow } from './api';
import { IntentKey } from './idempotency';

const schema = { parse: (data: unknown) => data as { ok: boolean } };

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json', ...headers },
        }),
      ),
    ),
  );
}
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api', () => {
  it('sends the idempotency key and parses the body with the contract schema', async () => {
    respond(201, { ok: true });
    await expect(
      api('/orders', { method: 'POST', body: { a: 1 }, idempotencyKey: 'k-1', schema }),
    ).resolves.toEqual({ ok: true });
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(url).toBe('/api/orders');
    expect(init?.headers).toMatchObject({
      'idempotency-key': 'k-1',
      'content-type': 'application/json',
    });
  });

  it('turns problem+json into an ApiError with the server code (a definitive answer)', async () => {
    respond(409, { type: 'about:blank', title: 'Conflict', status: 409, code: 'ORDER_EXPIRED' });
    const error = await api('/x', { schema }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: 'ORDER_EXPIRED', outcomeUnknown: false });
  });

  it('marks network failures and 5xx as "outcome unknown"', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('offline'))),
    );
    await expect(api('/x', { schema })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      outcomeUnknown: true,
    });
    respond(500, { type: 'about:blank', title: 'Error', status: 500, code: 'INTERNAL_ERROR' });
    await expect(api('/x', { schema })).rejects.toMatchObject({ outcomeUnknown: true });
  });

  it('a response that does not match the contract is an error, not silently accepted', async () => {
    respond(200, { unexpected: true });
    const strict = {
      parse: (data: unknown) => {
        if (typeof data !== 'object' || data === null || !('ok' in data)) throw new Error('bad');
        return data;
      },
    };
    await expect(api('/x', { schema: strict })).rejects.toMatchObject({
      code: 'UNEXPECTED_RESPONSE',
    });
  });

  it('tracks the server clock from the Date header (for the payment countdown)', async () => {
    const serverTime = Date.now() + 120_000;
    respond(200, { ok: true }, { date: new Date(serverTime).toUTCString() });
    await api('/x', { schema });
    expect(Math.abs(serverNow() - serverTime)).toBeLessThan(2_000);
  });
});

describe('IntentKey', () => {
  let n = 0;
  const keys = () => new IntentKey(() => `key-${String(++n)}`);

  it('reuses the key for the same payload until a definitive answer', () => {
    const intent = keys();
    const first = intent.keyFor({ outcome: 'succeeded' });
    expect(intent.keyFor({ outcome: 'succeeded' })).toBe(first); // double click
    intent.settle(new ApiError(0, 'NETWORK_ERROR', 'offline'));
    expect(intent.keyFor({ outcome: 'succeeded' })).toBe(first); // retry after network error
    intent.settle(new ApiError(503, 'INTERNAL_ERROR', 'down'));
    expect(intent.keyFor({ outcome: 'succeeded' })).toBe(first); // retry after 5xx
    intent.settle(); // success
    expect(intent.keyFor({ outcome: 'succeeded' })).not.toBe(first); // a new intent
  });

  it('a different payload, or a definitive 4xx, starts a new key', () => {
    const intent = keys();
    const success = intent.keyFor({ outcome: 'succeeded' });
    const failure = intent.keyFor({ outcome: 'failed', failureReason: 'card_declined' });
    expect(failure).not.toBe(success);
    intent.settle(new ApiError(409, 'ORDER_EXPIRED', 'closed'));
    expect(intent.keyFor({ outcome: 'failed', failureReason: 'card_declined' })).not.toBe(failure);
  });
});
