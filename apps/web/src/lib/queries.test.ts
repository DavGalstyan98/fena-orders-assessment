import type { OrderDetail } from '@fena/contracts';
import { describe, expect, it } from 'vitest';

import { ApiError } from './api';
import { errorMessage } from './errors';
import { formatMoney, formatPercent } from './money';
import { shouldPoll, shouldRetryQuery } from './queries';

type PollFields = Pick<OrderDetail, 'orderStatus' | 'refund' | 'confirmationEmail'>;
const order = (overrides: Partial<PollFields>): PollFields => ({
  orderStatus: 'confirmed',
  refund: null,
  confirmationEmail: { status: 'sent', sentAt: '2026-12-09T10:00:00.000Z' },
  ...overrides,
});

describe('shouldPoll', () => {
  it('polls while the server may change the order by itself, and stops when it cannot', () => {
    expect(shouldPoll(order({ orderStatus: 'awaiting_payment', confirmationEmail: null }))).toBe(
      true,
    );
    expect(shouldPoll(order({ confirmationEmail: { status: 'retrying', sentAt: null } }))).toBe(
      true,
    );
    expect(
      shouldPoll(
        order({
          refund: {
            id: '00000000-0000-4000-8000-000000000000',
            status: 'requested',
            amountMinor: 1,
            failureReason: null,
            createdAt: '2026-12-09T10:00:00.000Z',
            completedAt: null,
          },
        }),
      ),
    ).toBe(true);
    expect(shouldPoll(order({}))).toBe(false);
    expect(shouldPoll(order({ orderStatus: 'cancelled', confirmationEmail: null }))).toBe(false);
    expect(shouldPoll(undefined)).toBe(false);
  });
});

describe('shouldRetryQuery', () => {
  it('retries reads twice on network/5xx errors, never on a 4xx answer', () => {
    const network = new ApiError(0, 'NETWORK_ERROR', 'x');
    expect(shouldRetryQuery(0, network)).toBe(true);
    expect(shouldRetryQuery(2, network)).toBe(false);
    expect(shouldRetryQuery(0, new ApiError(404, 'ORDER_NOT_FOUND', 'x'))).toBe(false);
  });
});

describe('display helpers', () => {
  it('formats minor units without arithmetic on prices', () => {
    expect(formatMoney(14_574, 'GBP')).toBe('£145.74');
    expect(formatMoney(0, 'EUR')).toBe('€0.00');
    expect(formatPercent(1250)).toBe('12.5%');
  });

  it('maps server codes to user messages, and hides raw 5xx details', () => {
    expect(errorMessage(new ApiError(409, 'COUPON_IN_USE', 'raw'))).toMatch(
      /reserved by another unpaid order/,
    );
    expect(errorMessage(new ApiError(500, 'INTERNAL_ERROR', 'stack trace'))).toBe(
      'Something went wrong on our side. Please try again.',
    );
  });
});
