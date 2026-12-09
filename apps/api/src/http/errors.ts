import type { ErrorCode, Problem } from '@fena/contracts';
import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';

/** A business-rule rejection with a stable code. Thrown by services, rendered as problem+json. */
export class DomainError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  404: 'Not Found',
  409: 'Conflict',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
};

export function sendProblem(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  detail?: string,
  details?: unknown,
): FastifyReply {
  const body: Problem = {
    type: 'about:blank',
    title: TITLES[status] ?? 'Error',
    status,
    code,
    ...(detail === undefined ? {} : { detail }),
    ...(details === undefined ? {} : { details }),
  };
  return reply.code(status).type('application/problem+json').send(body);
}

function errorCodeFromParams(params: unknown): ErrorCode | undefined {
  if (typeof params !== 'object' || params === null || !('params' in params)) return undefined;
  const inner = params.params;
  if (typeof inner !== 'object' || inner === null || !('errorCode' in inner)) return undefined;
  return inner.errorCode === 'DUPLICATE_PRODUCT' ? 'DUPLICATE_PRODUCT' : undefined;
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) =>
    sendProblem(reply, 404, 'NOT_FOUND', `No route for ${request.method} ${request.url}`),
  );

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof DomainError) {
      return sendProblem(reply, error.status, error.code, error.message, error.details);
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      const issues = error.validation.map((issue) => ({
        path: issue.instancePath,
        message: issue.message ?? 'invalid',
      }));
      const specific = error.validation
        .map((issue) => errorCodeFromParams(issue.params))
        .find((code) => code !== undefined);
      return sendProblem(reply, 400, specific ?? 'VALIDATION_ERROR', 'Request validation failed', {
        issues,
      });
    }
    if (error.statusCode === 429) {
      return sendProblem(reply, 429, 'RATE_LIMITED', error.message);
    }
    // Fastify's own client errors (malformed JSON, body too large, wrong content type).
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      return sendProblem(reply, error.statusCode, 'VALIDATION_ERROR', error.message);
    }
    request.log.error({ err: error }, 'unhandled error');
    return sendProblem(reply, 500, 'INTERNAL_ERROR', `Unexpected error (request ${request.id})`);
  });
}
