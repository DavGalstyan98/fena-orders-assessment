import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

import { runMigrations } from '../../src/db/migrations.js';
import { databaseUrl, TEMPLATE_DATABASE } from './test-database.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Connection URL of the server's maintenance database (`postgres`). */
    adminDatabaseUrl: string;
  }
}

/** Same major version as docker-compose.yml, so tests exercise production SQL semantics. */
export const POSTGRES_IMAGE = 'postgres:17-alpine';

let container: StartedPostgreSqlContainer | undefined;

/**
 * One container per run. Migrations are applied once to a template database; every test file
 * then gets its own copy (CREATE DATABASE … TEMPLATE), so files run in parallel without sharing
 * state, and every copy starts from exactly the migrated schema.
 */
export async function setup(project: TestProject): Promise<void> {
  container = await new PostgreSqlContainer(POSTGRES_IMAGE).withDatabase('postgres').start();
  const adminUrl = container.getConnectionUri();
  const admin = await import('pg').then(({ default: pg }) => new pg.Client(adminUrl));
  await admin.connect();
  await admin.query(`CREATE DATABASE ${TEMPLATE_DATABASE}`);
  await admin.end();
  await runMigrations(databaseUrl(adminUrl, TEMPLATE_DATABASE));
  project.provide('adminDatabaseUrl', adminUrl);
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
