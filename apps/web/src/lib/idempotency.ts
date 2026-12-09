import { ApiError } from './api';

/**
 * One idempotency key per user intent. The same payload reuses the key until the server gives a
 * definitive answer, so a double click, a retry after a network error or a 5xx can never create
 * a second order, payment or refund. A different payload (e.g. "simulate failure" after
 * "simulate success") is a different intent and gets a new key.
 */
export class IntentKey {
  private current: { readonly payload: string; readonly key: string } | null = null;

  constructor(private readonly newKey: () => string = () => crypto.randomUUID()) {}

  keyFor(payload: unknown): string {
    const serialized = JSON.stringify(payload ?? null);
    if (this.current?.payload !== serialized) {
      this.current = { payload: serialized, key: this.newKey() };
    }
    return this.current.key;
  }

  /** Call when the request finished. Keeps the key only if the outcome is unknown. */
  settle(error?: unknown): void {
    if (error instanceof ApiError && error.outcomeUnknown) return;
    this.current = null;
  }
}
