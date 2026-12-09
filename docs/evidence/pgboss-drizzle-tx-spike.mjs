// Throwaway verification spike (not application code). Run on 2026-12-09 against a temporary
// postgres:17 container on port 55432; all checks passed. The permanent version of these checks is
// apps/api/test/integration/transactional-enqueue.test.ts.
// Question: does pg-boss + Drizzle (node-postgres) enqueue atomically with business writes?
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { PgBoss, fromDrizzle } from 'pg-boss';
import assert from 'node:assert/strict';

const url = 'postgres://postgres:spike@localhost:55432/postgres';
const pool = new pg.Pool({ connectionString: url });
const db = drizzle(pool);
const boss = new PgBoss({ connectionString: url });
boss.on('error', (e) => console.error('boss error', e));
await boss.start();
await boss.createQueue('email', { retryLimit: 3, retryDelay: 1, retryBackoff: false });
await db.execute(sql`create table if not exists orders(id text primary key, status text not null)`);
await db.execute(sql`truncate orders`);

const jobCount = async (key) =>
  Number(
    (
      await pool.query(
        `select count(*) from pgboss.job where name='email' and data->>'orderId'=$1`,
        [key],
      )
    ).rows[0].count,
  );

// A. rollback: business row and job both disappear
await assert.rejects(
  db.transaction(async (tx) => {
    await tx.execute(sql`insert into orders values ('A','paid')`);
    await boss.send('email', { orderId: 'A' }, { db: fromDrizzle(tx, sql) });
    throw new Error('simulated failure after enqueue');
  }),
);
assert.equal(
  Number((await pool.query(`select count(*) from orders where id='A'`)).rows[0].count),
  0,
);
assert.equal(await jobCount('A'), 0);
console.log('A ok: rollback removes both business row and job');

// B + C. commit: job invisible to other connections until commit, then present
await db.transaction(async (tx) => {
  await tx.execute(sql`insert into orders values ('B','paid')`);
  const id = await boss.send('email', { orderId: 'B' }, { db: fromDrizzle(tx, sql) });
  assert.ok(id, 'send returned an id inside tx');
  assert.equal(await jobCount('B'), 0, 'job must not be visible outside tx before commit');
});
assert.equal(await jobCount('B'), 1);
console.log('B/C ok: job invisible before commit, present after commit');

// D. at-least-once delivery with retry after a handler failure
let attempts = 0;
const done = new Promise((resolve) => {
  boss.work('email', { pollingIntervalSeconds: 0.5 }, async ([job]) => {
    attempts++;
    if (attempts === 1) throw new Error('simulated provider outage');
    resolve(job.data.orderId);
  });
});
assert.equal(await done, 'B');
assert.equal(attempts, 2);
console.log('D ok: failed handler was retried, delivered on attempt', attempts);

await boss.stop({ graceful: true, timeout: 5000 });
await pool.end();
console.log('ALL OK');
