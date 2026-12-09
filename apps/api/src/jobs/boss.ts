import { PgBoss } from 'pg-boss';

export interface BossOptions {
  readonly connectionString: string;
  readonly onError: (error: Error) => void;
  /**
   * 'producer' (API): only sends jobs inside business transactions; runs no maintenance,
   * schedules or schema migration. 'worker': full pg-boss runtime.
   */
  readonly role?: 'producer' | 'worker';
  /**
   * Worker only. pg-boss fails (and so retries) jobs that exceeded their expireInSeconds, i.e. were
   * held by a crashed worker, during a supervise pass that also wins the queue's monitor claim: so
   * at most every max(superviseIntervalSeconds, monitorIntervalSeconds). Both default to 60 s.
   * Verified in test/integration/email-smtp.test.ts.
   */
  readonly superviseIntervalSeconds?: number;
}

/**
 * Creates (but does not start) a pg-boss instance. pg-boss emits 'error' for
 * background failures such as a lost DB connection; an unhandled 'error' event
 * would crash the process, so a handler is mandatory.
 */
export function createBoss({
  connectionString,
  onError,
  role = 'worker',
  superviseIntervalSeconds,
}: BossOptions): PgBoss {
  const boss =
    role === 'producer'
      ? new PgBoss({ connectionString, supervise: false, schedule: false, migrate: false, max: 2 })
      : new PgBoss({
          connectionString,
          ...(superviseIntervalSeconds === undefined
            ? {}
            : { superviseIntervalSeconds, monitorIntervalSeconds: superviseIntervalSeconds }),
        });
  boss.on('error', onError);
  return boss;
}
