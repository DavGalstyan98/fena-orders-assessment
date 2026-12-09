import { describe, expect, it } from 'vitest';

import { canonicalJson, requestHash } from '../../http/idempotency.js';
import { availableActions, maskEmail } from './order-queries.js';

describe('availableActions follows the state machine', () => {
  it.each([
    ['pending', true, false, ['pay']],
    ['failed', true, false, ['pay']],
    ['pending', false, false, []], // past expires_at, worker not yet run
    ['failed', false, false, []],
    ['paid', false, false, ['requestRefund']],
    ['paid', false, true, []], // refund already in progress
    ['expired', false, false, []],
    ['refunded', false, false, []],
  ] as const)(
    '%s, in window=%s, active refund=%s → %j',
    (paymentStatus, withinPaymentWindow, hasActiveRefund, expected) => {
      expect(availableActions({ paymentStatus, withinPaymentWindow, hasActiveRefund })).toEqual(
        expected,
      );
    },
  );
});

describe('maskEmail', () => {
  it.each([
    ['alice@example.com', 'a***@example.com'],
    ['Dana.Smith@Example.com', 'D***@Example.com'],
    ['x@y.io', 'x***@y.io'],
    ['broken', '***'],
  ])('%s → %s', (email, masked) => {
    expect(maskEmail(email)).toBe(masked);
  });
});

describe('idempotency request hash', () => {
  it('is independent of object key order at every level, but not of array order or values', () => {
    const a = {
      email: 'a@b.c',
      items: [
        { productId: 'p1', quantity: 1 },
        { productId: 'p2', quantity: 2 },
      ],
    };
    const reordered = {
      items: [
        { quantity: 1, productId: 'p1' },
        { quantity: 2, productId: 'p2' },
      ],
      email: 'a@b.c',
    };
    expect(canonicalJson(reordered)).toBe(canonicalJson(a));
    expect(requestHash(reordered)).toBe(requestHash(a));
    expect(requestHash({ ...a, items: [...a.items].reverse() })).not.toBe(requestHash(a));
    expect(requestHash({ ...a, couponCode: 'X' })).not.toBe(requestHash(a));
    expect(requestHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });
});
