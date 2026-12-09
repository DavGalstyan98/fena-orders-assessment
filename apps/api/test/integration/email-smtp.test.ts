/**
 * Confirmation emails through real SMTP to a real Mailpit server, processed by the real worker
 * (pg-boss). SMTP failures are real "451" replies from Mailpit's fault injection, not mocks.
 * Retry settings are shortened for the test; the same code reads them from config in production.
 */
import type { OrderDetail, PaymentAttemptResponse } from '@fena/contracts';
import type { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createBoss } from '../../src/jobs/boss.js';
import { enqueue } from '../../src/jobs/enqueue.js';
import { EMAIL_SEND_QUEUE, type EmailRetryOptions } from '../../src/jobs/queues.js';
import { startWorker } from '../../src/jobs/worker.js';
import { formatMoney } from '../../src/modules/notifications/confirmation-email.js';
import { createSmtpMailer, type Mailer } from '../../src/modules/notifications/mailer.js';
import {
  NotificationBusyError,
  sendNotification,
} from '../../src/modules/notifications/send-notification.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { captureLogs } from '../helpers/mailer.js';
import { type Mailpit, startMailpit } from '../helpers/mailpit.js';
import { ALICE, mug, orderRow, payOrder, placeOrder } from '../helpers/orders.js';

const RETRY: EmailRetryOptions = {
  retryLimit: 3,
  retryDelaySeconds: 1,
  retryDelayMaxSeconds: 4,
  expireInSeconds: 2,
};

let t: TestApp;
let mailpit: Mailpit;
let mailer: Mailer;
let worker: PgBoss | undefined;
const logs = captureLogs();

beforeAll(async () => {
  [t, mailpit] = await Promise.all([startTestApp(), startMailpit()]);
  mailer = createSmtpMailer({
    SMTP_HOST: mailpit.smtpHost,
    SMTP_PORT: mailpit.smtpPort,
    SMTP_FROM: 'Fena Orders <orders@fena.test>',
    SMTP_TIMEOUT_MS: 5_000,
    SMTP_SEND_DEADLINE_MS: 30_000,
  });
}, 180_000);

afterAll(async () => {
  mailer.close();
  await Promise.all([t.close(), mailpit.stop()]);
});

async function startTestWorker(): Promise<PgBoss> {
  const boss = createBoss({
    connectionString: t.databaseUrl,
    role: 'worker',
    superviseIntervalSeconds: 1,
    onError: () => undefined,
  });
  await boss.start();
  await startWorker({
    db: t.database.db,
    boss,
    log: logs.log,
    mailer,
    emailRetry: RETRY,
    pollingIntervalSeconds: 0.5,
  });
  worker = boss;
  return boss;
}
async function stopWorker(): Promise<void> {
  await worker?.stop({ graceful: false });
  worker = undefined;
}
afterEach(async () => {
  await mailpit.failRecipients(false);
  await stopWorker();
});

const sql = (text: string, values: unknown[] = []) => t.database.pool.query(text, values);
interface NotificationRow {
  id: string;
  status: string;
  attempts: number;
  last_error: string | null;
}
async function notificationOf(orderId: string): Promise<NotificationRow> {
  const result = await sql(
    `SELECT id, status, attempts, last_error FROM notifications WHERE order_id = $1`,
    [orderId],
  );
  const row = result.rows[0] as NotificationRow | undefined;
  if (!row) throw new Error('no notification');
  return row;
}
const waitForStatus = (orderId: string, status: string, timeout = 20_000) =>
  vi.waitFor(
    async () => {
      expect((await notificationOf(orderId)).status).toBe(status);
    },
    { timeout, interval: 100 },
  );
const messageIdOf = (notificationId: string) =>
  `order-confirmation.${notificationId}@fena-orders.local`;
async function messagesFor(notificationId: string) {
  return (await mailpit.messages()).filter((m) => m.MessageID === messageIdOf(notificationId));
}
async function paidOrder(body: Record<string, unknown>): Promise<OrderDetail> {
  const order = (await placeOrder(t.app, body)).json<OrderDetail>();
  const paid = await payOrder(t.app, order.id);
  expect(paid.statusCode).toBe(201);
  return paid.json<PaymentAttemptResponse>().order;
}

describe('delivery through real SMTP', () => {
  it('sends one complete confirmation, built from the order snapshot, to the address on the order', async () => {
    await startTestWorker();
    const order = (
      await placeOrder(t.app, {
        email: ALICE,
        items: [...mug(3), { productId: 'prd_011', quantity: 5 }],
        couponCode: 'WELCOME10',
      })
    ).json<OrderDetail>();
    // Catalogue and customer change after the order was placed: the email must not follow.
    await sql(`UPDATE products SET name = 'Renamed Mug', price_gbp_minor = 1 WHERE id = 'prd_008'`);
    await sql(`UPDATE customers SET name = 'Someone Else' WHERE id = 'cus_001'`);
    try {
      const payment = await payOrder(t.app, order.id);
      expect(payment.statusCode).toBe(201);
      await waitForStatus(order.id, 'sent');
    } finally {
      await sql(
        `UPDATE products SET name = 'Ceramic Mug', price_gbp_minor = 333 WHERE id = 'prd_008'`,
      );
      await sql(`UPDATE customers SET name = 'Alice Taylor' WHERE id = 'cus_001'`);
    }

    const notification = await notificationOf(order.id);
    expect(notification).toMatchObject({ attempts: 1, last_error: null });
    const [message, ...others] = await messagesFor(notification.id);
    expect(others).toEqual([]);
    expect(message?.To.map((to) => to.Address)).toEqual(['alice@example.com']);
    expect(message?.Subject).toBe(
      `Order ${order.id.slice(0, 8).toUpperCase()} confirmed: ${formatMoney(order.totals.totalMinor, 'GBP')}`,
    );

    const { Text } = await mailpit.text(message?.ID ?? '');
    expect(Text).toContain('Hello Alice Taylor,');
    expect(Text).toContain('3 × Ceramic Mug @ £3.33 excl. VAT');
    expect(Text).toContain('(2 of 5 on backorder, shipped when back in stock)');
    expect(Text).toContain(
      `Discount (WELCOME10, 10%): -${formatMoney(order.totals.discountMinor, 'GBP')}`,
    );
    expect(Text).toContain(`VAT (20%): ${formatMoney(order.totals.vatMinor, 'GBP')}`);
    expect(Text).toContain(`Total paid: ${formatMoney(order.totals.totalMinor, 'GBP')}`);
    expect(Text).not.toContain('Renamed');

    const detail = (
      await t.app.inject({ method: 'GET', url: `/api/orders/${order.id}` })
    ).json<OrderDetail>();
    expect(detail.confirmationEmail?.status).toBe('sent');
    expect(detail.confirmationEmail?.sentAt).not.toBeNull();
  });

  it('recovers from temporary SMTP failures without touching the paid order', async () => {
    await startTestWorker();
    await mailpit.failRecipients(true);
    const order = await paidOrder({ email: 'charlie@example.com', items: mug(1) });

    await vi.waitFor(
      async () => {
        expect((await notificationOf(order.id)).attempts).toBeGreaterThanOrEqual(2);
      },
      { timeout: 20_000, interval: 100 },
    );
    const failing = await notificationOf(order.id);
    expect(failing.status).toBe('retrying');
    expect(failing.last_error).toContain('451');
    expect(failing.last_error).not.toMatch(/@example\.com/);
    expect(await orderRow(t.database.pool, order.id)).toMatchObject({
      payment_status: 'paid',
      order_status: 'confirmed',
    });

    await mailpit.failRecipients(false);
    await waitForStatus(order.id, 'sent');
    expect(await messagesFor(failing.id)).toHaveLength(1);
  });

  it('gives up after the configured retries with exponential backoff, and shows the email as failed', async () => {
    await startTestWorker();
    await mailpit.failRecipients(true);
    const order = await paidOrder({ email: 'ben@example.com', items: mug(1) });
    const { id } = await notificationOf(order.id);

    await waitForStatus(order.id, 'failed', 30_000);
    expect(await notificationOf(order.id)).toMatchObject({ attempts: RETRY.retryLimit + 1 });
    expect(await orderRow(t.database.pool, order.id)).toMatchObject({
      payment_status: 'paid',
      order_status: 'confirmed',
    });
    const detail = (
      await t.app.inject({ method: 'GET', url: `/api/orders/${order.id}` })
    ).json<OrderDetail>();
    expect(detail).toMatchObject({
      paymentStatus: 'paid',
      confirmationEmail: { status: 'failed', sentAt: null },
    });
    expect(await messagesFor(id)).toEqual([]);

    // Measured, not assumed: gaps between attempts follow pg-boss's backoff
    // delay × 2^(n−1) … delay × 2^n (random jitter), capped at retryDelayMax, plus polling.
    const attemptTimes = logs.lines
      .map((line) => JSON.parse(line) as { notificationId?: string; msg: string; time: number })
      .filter(
        (entry) => entry.notificationId === id && entry.msg === 'confirmation email attempt failed',
      )
      .map((entry) => entry.time);
    expect(attemptTimes).toHaveLength(4);
    const gaps = attemptTimes.slice(1).map((time, i) => (time - (attemptTimes[i] ?? 0)) / 1000);
    const bounds = [
      [1, 2],
      [2, 4],
      [4, 4],
    ] as const;
    gaps.forEach((gap, i) => {
      const [low, high] = bounds[i] ?? [0, 0];
      expect(gap).toBeGreaterThanOrEqual(low - 0.05);
      expect(gap).toBeLessThanOrEqual(high + 1.5);
    });
  });
});

describe('at-least-once delivery: duplicates and crashes', () => {
  it('concurrent and repeated jobs for one notification send it once', async () => {
    await stopWorker();
    const order = await paidOrder({ email: 'aoife@example.com', items: mug(1) });
    const { id } = await notificationOf(order.id);
    const outcomes = await Promise.allSettled(
      Array.from({ length: 4 }, () => sendNotification(t.database.db, mailer, id, logs.log)),
    );
    const sent = outcomes.filter((o) => o.status === 'fulfilled' && o.value === 'sent');
    expect(sent).toHaveLength(1);
    // The others found it locked mid-send (and will be retried) or already sent, depending on timing.
    for (const o of outcomes) {
      if (o.status === 'rejected') expect(o.reason).toBeInstanceOf(NotificationBusyError);
      else expect(['sent', 'already_sent']).toContain(o.value);
    }
    expect(await sendNotification(t.database.db, mailer, id, logs.log)).toBe('already_sent');
    // The original job and two duplicates run through the worker too: all acknowledged, no resend.
    await t.database.db.transaction(async (tx) => {
      await enqueue(t.boss, tx, EMAIL_SEND_QUEUE, { notificationId: id });
      await enqueue(t.boss, tx, EMAIL_SEND_QUEUE, { notificationId: id });
    });
    await startTestWorker();
    await vi.waitFor(
      async () => {
        const jobs = await sql(
          `SELECT state FROM pgboss.job WHERE name = 'email.send' AND data->>'notificationId' = $1`,
          [id],
        );
        expect(jobs.rows).toEqual([
          { state: 'completed' },
          { state: 'completed' },
          { state: 'completed' },
        ]);
      },
      { timeout: 15_000, interval: 100 },
    );
    expect(await messagesFor(id)).toHaveLength(1);
  });

  it('a job held by a crashed worker is retried after expireInSeconds by the supervisor (measured)', async () => {
    await stopWorker();
    const order = await paidOrder({ email: 'dana.smith@example.com', items: mug(1) });
    const { id } = await notificationOf(order.id);
    // A worker takes the job and dies without finishing it.
    const [taken] = await t.boss.fetch(EMAIL_SEND_QUEUE);
    expect(taken?.data).toEqual({ notificationId: id });
    const takenAt = Date.now();

    await startTestWorker();
    await waitForStatus(order.id, 'sent', 20_000);
    const recoveredAfter = (Date.now() - takenAt) / 1000;
    // Not before the job's expiry; within expiry + supervisor interval + first retry delay + slack.
    expect(recoveredAfter).toBeGreaterThanOrEqual(RETRY.expireInSeconds);
    expect(recoveredAfter).toBeLessThanOrEqual(RETRY.expireInSeconds + 1 + 2 + 3);
    const job = await sql(`SELECT state, retry_count FROM pgboss.job WHERE id = $1`, [taken?.id]);
    expect(job.rows).toEqual([{ state: 'completed', retry_count: 1 }]);
    expect(await messagesFor(id)).toHaveLength(1);
  });

  it('documents the unavoidable duplicate: SMTP accepted, but recording "sent" failed', async () => {
    await stopWorker();
    const order = await paidOrder({ email: 'siobhan@example.com', items: mug(1) });
    const { id } = await notificationOf(order.id);
    // Fails the commit of "sent" exactly once, after the SMTP server has accepted the message.
    // (A sequence, because it is not rolled back with the failing transaction.)
    await sql(`CREATE SEQUENCE fault_once`);
    await sql(`CREATE FUNCTION fail_sent_once() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.status = 'sent' AND nextval('fault_once') = 1 THEN RAISE EXCEPTION 'crash before commit'; END IF;
      RETURN NEW; END $$`);
    await sql(
      `CREATE TRIGGER fail_sent_once BEFORE UPDATE ON notifications FOR EACH ROW EXECUTE FUNCTION fail_sent_once()`,
    );
    try {
      await startTestWorker();
      await waitForStatus(order.id, 'sent');
    } finally {
      await sql('DROP TRIGGER fail_sent_once ON notifications');
      await sql('DROP FUNCTION fail_sent_once()');
      await sql('DROP SEQUENCE fault_once');
    }
    // At-least-once, not exactly-once: the customer received it twice, with the same Message-ID.
    const copies = await messagesFor(id);
    expect(copies).toHaveLength(2);
    expect(new Set(copies.map((m) => m.MessageID)).size).toBe(1);
  });
});

describe('logging', () => {
  it('never writes customer email addresses or names to the worker log', () => {
    expect(logs.lines.length).toBeGreaterThan(0);
    for (const line of logs.lines) {
      expect(line).not.toMatch(/@example\.com/i);
      expect(line).not.toMatch(/Alice|Charlie|Taylor/);
    }
  });
});
