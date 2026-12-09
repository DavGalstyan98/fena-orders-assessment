import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { inject } from 'vitest';

export const TEMPLATE_DATABASE = 'orders_template';

export function databaseUrl(adminUrl: string, database: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

async function withAdmin<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client(inject('adminDatabaseUrl'));
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** A fresh database copied from the migrated template. Returns its connection URL. */
export async function createMigratedDatabase(): Promise<string> {
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  await withAdmin(async (client) => {
    // Serialise template copies across parallel test files: CREATE DATABASE fails if another
    // session is copying the same template at the same moment.
    await client.query('SELECT pg_advisory_lock(7310)');
    try {
      await client.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DATABASE}`);
    } finally {
      await client.query('SELECT pg_advisory_unlock(7310)');
    }
  });
  return databaseUrl(inject('adminDatabaseUrl'), name);
}

/** A fresh database with no schema at all (for migration tests). */
export async function createEmptyDatabase(): Promise<string> {
  const name = `empty_${randomUUID().replaceAll('-', '')}`;
  await withAdmin((client) => client.query(`CREATE DATABASE ${name}`));
  return databaseUrl(inject('adminDatabaseUrl'), name);
}
