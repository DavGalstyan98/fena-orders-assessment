/**
 * Typed fetch wrapper. Every response is parsed with the shared contract schema, so a drift
 * between API and UI fails loudly. Errors become ApiError with the server's error `code`.
 */
import { type ErrorCode, problemSchema } from '@fena/contracts';

export interface Schema<T> {
  parse(data: unknown): T;
}

export type ClientErrorCode = ErrorCode | 'NETWORK_ERROR' | 'UNEXPECTED_RESPONSE';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ClientErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /**
   * No definitive answer from the server (network failure or 5xx): the operation may or may not
   * have happened, so a retry must reuse the same idempotency key.
   */
  get outcomeUnknown(): boolean {
    return this.status === 0 || this.status >= 500;
  }
}

/** Server clock minus client clock (ms), from the Date header of the latest response. */
let serverOffsetMs = 0;
export const serverNow = (): number => Date.now() + serverOffsetMs;

interface RequestOptions<T> {
  readonly method?: 'GET' | 'POST';
  readonly body?: unknown;
  readonly idempotencyKey?: string;
  readonly schema: Schema<T>;
}

export async function api<T>(path: string, options: RequestOptions<T>): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;

  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'Could not reach the server. Check your connection.');
  }

  const date = response.headers.get('date');
  if (date) {
    const server = Date.parse(date);
    if (!Number.isNaN(server)) serverOffsetMs = server - Date.now();
  }

  const data: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const problem = problemSchema.safeParse(data);
    if (problem.success) {
      throw new ApiError(
        response.status,
        problem.data.code,
        problem.data.detail ?? problem.data.title,
        problem.data.details,
      );
    }
    throw new ApiError(response.status, 'UNEXPECTED_RESPONSE', `Server error (${response.status})`);
  }
  try {
    return options.schema.parse(data);
  } catch {
    throw new ApiError(response.status, 'UNEXPECTED_RESPONSE', 'Unexpected response from server');
  }
}
