/**
 * Simulated refund provider (in production: the PSP's refunds API). It behaves like a real one in
 * the way that matters for correctness: the caller's idempotency key (our refund id) is recorded
 * with the outcome, so repeating a call (a retry, a duplicate job, a retry after a crash) returns
 * the original result and never moves money twice.
 *
 * Its records are committed on their own, outside the caller's transaction, as an external system's
 * would be: a crash after the provider call cannot roll the refund back at the provider.
 *
 * `decide` lets tests inject provider declines and outages; the running system always succeeds
 * (a runtime fault toggle was an optional extra, not built).
 */
import { eq } from 'drizzle-orm';

import type { Database } from '../../db/client.js';
import { fakeProviderRefunds } from '../../db/schema.js';

export interface ProviderRefundRequest {
  readonly idempotencyKey: string;
  readonly amountMinor: number;
  readonly currency: 'GBP' | 'EUR';
}

/** `cancelled`: the key was voided (cancel()) before any refund was made under it. */
export interface ProviderRefundResult {
  readonly outcome: 'succeeded' | 'declined' | 'cancelled';
}

/** The provider could not be reached or answered with a temporary error: nothing was processed. */
export class ProviderUnavailableError extends Error {
  constructor() {
    super('refund provider temporarily unavailable');
  }
}

export interface RefundProvider {
  refund(request: ProviderRefundRequest): Promise<ProviderRefundResult>;
  /**
   * Makes the outcome for this key final: if nothing is recorded yet, records `cancelled`, so a
   * call still in flight (or any later call) with this key can no longer refund. Returns the
   * final outcome, which is the earlier result if one won the race. Idempotent.
   */
  cancel(request: ProviderRefundRequest): Promise<ProviderRefundResult>;
}

export type ProviderDecision = 'succeed' | 'decline' | 'unavailable';

export function createSimulatedRefundProvider(
  db: Database,
  /** May be async: a test can hold a call "in flight" at the provider. */
  decide: (request: ProviderRefundRequest) => ProviderDecision | Promise<ProviderDecision> = () =>
    'succeed',
): RefundProvider {
  async function lookup(idempotencyKey: string): Promise<ProviderRefundResult | null> {
    const [row] = await db
      .select({ outcome: fakeProviderRefunds.outcome })
      .from(fakeProviderRefunds)
      .where(eq(fakeProviderRefunds.refundId, idempotencyKey));
    return row ? { outcome: row.outcome } : null;
  }

  /**
   * The record is the refund: money moves only for the call whose record wins the primary key.
   * Concurrent calls (first calls, or a call racing cancel()) all return the winner's outcome.
   */
  async function recordFirst(
    request: ProviderRefundRequest,
    outcome: ProviderRefundResult['outcome'],
  ): Promise<ProviderRefundResult> {
    await db
      .insert(fakeProviderRefunds)
      .values({
        refundId: request.idempotencyKey,
        amountMinor: request.amountMinor,
        currency: request.currency,
        outcome,
      })
      .onConflictDoNothing();
    const stored = await lookup(request.idempotencyKey);
    if (!stored) throw new Error('provider record missing after insert');
    return stored;
  }

  return {
    async refund(request) {
      const recorded = await lookup(request.idempotencyKey);
      if (recorded) return recorded; // idempotent replay: no second decision, no second refund
      const decision = await decide(request);
      if (decision === 'unavailable') throw new ProviderUnavailableError();
      return recordFirst(request, decision === 'succeed' ? 'succeeded' : 'declined');
    },
    async cancel(request) {
      return (await lookup(request.idempotencyKey)) ?? recordFirst(request, 'cancelled');
    },
  };
}
