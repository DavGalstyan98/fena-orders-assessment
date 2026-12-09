import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';

export type Database = NodePgDatabase;

/** A Drizzle transaction handle. Service functions take this explicitly so transaction
 *  boundaries stay visible at every call site. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Anything that can run queries: the pool-backed database or an open transaction. */
export type Executor = Database | Tx;

export interface DatabaseHandle {
  readonly pool: pg.Pool;
  readonly db: Database;
  close(): Promise<void>;
}

export function createDatabase(connectionString: string): DatabaseHandle {
  const pool = new pg.Pool({ connectionString, max: 10 });
  const db = drizzle({ client: pool });
  return {
    pool,
    db,
    close: () => pool.end(),
  };
}
