/**
 * Idempotency keys for state-changing requests (docs/DECISIONS.md).
 *
 * The key row is inserted at the start of the business transaction and its response is stored
 * before commit, so the key and the effect commit or roll back together:
 *  - a concurrent request with the same key waits on the key's primary-key index until the
 *    first transaction ends, then replays its response (or, if it rolled back, runs fresh);
 *  - a crash before commit leaves no key behind, so a retry simply runs again;
 *  - business rejections roll back and are not stored, so a retry re-evaluates.
 *
 * Only identifiers of what the request created are stored, never a snapshot of mutable state:
 * the route renders the response from the current state, so a replay cannot present an old
 * order status as current.
 */
import { createHash } from 'node:crypto';

import { and, eq } from 'drizzle-orm';

import type { Database, Tx } from '../db/client.js';
import { idempotencyKeys } from '../db/schema.js';
import { DomainError } from './errors.js';

export interface StoredResponse<TBody> {
  readonly status: number;
  readonly body: TBody;
}

export interface IdempotentResult<TBody> extends StoredResponse<TBody> {
  readonly replayed: boolean;
}

/** JSON with object keys sorted at every level, so equal payloads hash equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return inner;
    return Object.fromEntries(
      Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

export function requestHash(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

export async function runIdempotent<TBody>(
  db: Database,
  request: { readonly scope: string; readonly key: string; readonly payload: unknown },
  run: (tx: Tx) => Promise<StoredResponse<TBody>>,
  /** Validates a stored body on replay (it was produced by this code, but is read from JSON). */
  parseStored: (body: unknown) => TBody,
): Promise<IdempotentResult<TBody>> {
  const hash = requestHash(request.payload);
  return db.transaction(
    async (tx) => {
      // Blocks while another transaction holds the same key; returns no row if that one committed.
      const inserted = await tx
        .insert(idempotencyKeys)
        .values({ scope: request.scope, key: request.key, requestHash: hash })
        .onConflictDoNothing()
        .returning({ key: idempotencyKeys.key });

      if (inserted.length === 0) {
        const [existing] = await tx
          .select()
          .from(idempotencyKeys)
          .where(
            and(eq(idempotencyKeys.scope, request.scope), eq(idempotencyKeys.key, request.key)),
          );
        const storedStatus = existing?.responseStatus;
        if (existing === undefined || typeof storedStatus !== 'number') {
          // Unreachable: a committed key always carries its response (same transaction).
          throw new Error('idempotency key exists without a stored response');
        }
        if (existing.requestHash !== hash) {
          throw new DomainError(
            422,
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used with a different request body',
          );
        }
        return {
          status: storedStatus,
          body: parseStored(existing.responseBody),
          replayed: true,
        };
      }

      const response = await run(tx);
      await tx
        .update(idempotencyKeys)
        .set({ responseStatus: response.status, responseBody: response.body })
        .where(and(eq(idempotencyKeys.scope, request.scope), eq(idempotencyKeys.key, request.key)));
      return { ...response, replayed: false };
    },
    // Row locks taken by the business logic give the consistency it needs; READ COMMITTED lets
    // a request blocked on a lock see the committed result instead of failing with 40001.
    { isolationLevel: 'read committed' },
  );
}
