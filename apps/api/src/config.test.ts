import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from './config.js';

const validEnv = { DATABASE_URL: 'postgres://orders:secret-password@localhost:5432/orders' };

function captureConfigError(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error: unknown) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('expected loadConfig to throw ConfigError');
}

describe('loadConfig', () => {
  it('applies safe defaults when only the database URL is given', () => {
    expect(loadConfig(validEnv)).toEqual({
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: 3000,
      LOG_LEVEL: 'info',
      DATABASE_URL: validEnv.DATABASE_URL,
      ENABLE_DEV_TOOLS: false,
      RATE_LIMIT_MAX: 300,
      RATE_LIMIT_WINDOW_SECONDS: 60,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: 1025,
      SMTP_FROM: 'Fena Orders <orders@fena.test>',
      SMTP_TIMEOUT_MS: 10_000,
      SMTP_SEND_DEADLINE_MS: 30_000,
      EMAIL_RETRY_LIMIT: 8,
      EMAIL_RETRY_DELAY_SECONDS: 5,
      EMAIL_RETRY_DELAY_MAX_SECONDS: 900,
    });
  });

  it('fails fast when DATABASE_URL is missing', () => {
    expect(captureConfigError({}).issues).toEqual([expect.stringContaining('DATABASE_URL')]);
  });

  it('rejects non-PostgreSQL connection strings', () => {
    const error = captureConfigError({ DATABASE_URL: 'mysql://localhost/orders' });
    expect(error.issues).toEqual([expect.stringContaining('DATABASE_URL')]);
  });

  it('rejects an out-of-range port instead of silently defaulting', () => {
    const error = captureConfigError({ ...validEnv, PORT: '70000' });
    expect(error.issues).toEqual([expect.stringContaining('PORT')]);
  });

  it('only accepts the literal strings true/false for flags', () => {
    expect(loadConfig({ ...validEnv, ENABLE_DEV_TOOLS: 'true' }).ENABLE_DEV_TOOLS).toBe(true);
    expect(captureConfigError({ ...validEnv, ENABLE_DEV_TOOLS: 'yes' }).issues).toEqual([
      expect.stringContaining('ENABLE_DEV_TOOLS'),
    ]);
  });

  it('refuses to start with dev tools enabled in production', () => {
    const error = captureConfigError({
      ...validEnv,
      NODE_ENV: 'production',
      ENABLE_DEV_TOOLS: 'true',
    });
    expect(error.issues).toEqual([
      'ENABLE_DEV_TOOLS: ENABLE_DEV_TOOLS must not be enabled when NODE_ENV=production',
    ]);
  });

  it('never echoes secret values in error messages', () => {
    const error = captureConfigError({
      DATABASE_URL: 'postgres://orders:secret-password@localhost:5432/orders',
      PORT: 'not-a-port',
    });
    expect(error.message).not.toContain('secret-password');
    expect(error.message).not.toContain('not-a-port');
  });

  it('defaults to dev tools off and a generous per-instance rate limit', () => {
    expect(loadConfig(validEnv)).toMatchObject({
      ENABLE_DEV_TOOLS: false,
      RATE_LIMIT_MAX: 300,
      RATE_LIMIT_WINDOW_SECONDS: 60,
    });
    expect(
      loadConfig({ ...validEnv, RATE_LIMIT_MAX: '20', RATE_LIMIT_WINDOW_SECONDS: '10' }),
    ).toMatchObject({
      RATE_LIMIT_MAX: 20,
      RATE_LIMIT_WINDOW_SECONDS: 10,
    });
    expect(() => loadConfig({ ...validEnv, RATE_LIMIT_MAX: '0' })).toThrow(ConfigError);
  });
});
