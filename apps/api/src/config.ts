import { z } from 'zod';

const booleanFlag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

const configSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().min(1).default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: z
      .url({ protocol: /^postgres(ql)?$/ })
      .describe('PostgreSQL connection string, e.g. postgres://user:pass@localhost:5432/db'),
    ENABLE_DEV_TOOLS: booleanFlag,
    // Per client IP, per API instance (in-memory). Generous defaults suit local development and
    // the frontend's polling; see SECURITY.md for the multi-instance limitation.
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
    RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
    // SMTP (worker only). Defaults match the local Mailpit container.
    SMTP_HOST: z.string().min(1).default('127.0.0.1'),
    SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(1025),
    SMTP_FROM: z.string().min(3).default('Fena Orders <orders@fena.test>'),
    /** Inactivity limits: applied separately to connecting, the server greeting and socket idle. */
    SMTP_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(10_000),
    /**
     * Total deadline for one send, however the time is spent (a server that answers slowly but
     * never goes idle passes every inactivity limit). Kept below the email job's 60 s expiry.
     */
    SMTP_SEND_DEADLINE_MS: z.coerce.number().int().min(100).max(45_000).default(30_000),
    // Email retries: pg-boss exponential backoff with jitter, then the dead-letter queue.
    EMAIL_RETRY_LIMIT: z.coerce.number().int().min(0).max(20).default(8),
    EMAIL_RETRY_DELAY_SECONDS: z.coerce.number().int().min(1).default(5),
    EMAIL_RETRY_DELAY_MAX_SECONDS: z.coerce.number().int().min(1).default(900),
  })
  .refine((config) => !(config.NODE_ENV === 'production' && config.ENABLE_DEV_TOOLS), {
    error: 'ENABLE_DEV_TOOLS must not be enabled when NODE_ENV=production',
    path: ['ENABLE_DEV_TOOLS'],
  });

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Validates environment variables once at startup and fails fast.
 * Error messages name the variable and the rule, never the value, so secrets
 * such as DATABASE_URL passwords cannot leak into logs.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  return result.data;
}
