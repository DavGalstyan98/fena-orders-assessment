/** Payment never waits for, or depends on, email; a silent SMTP server cannot hang the worker. */
import { createServer, type Server, type Socket } from 'node:net';

import type { PaymentAttemptResponse } from '@fena/contracts';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBoss } from '../../src/jobs/boss.js';
import { startWorker } from '../../src/jobs/worker.js';
import { createSmtpMailer } from '../../src/modules/notifications/mailer.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { FakeMailer } from '../helpers/mailer.js';
import { mug, orderRow, payOrder, placeOrder } from '../helpers/orders.js';

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
}, 120_000);
afterAll(async () => {
  await t.close();
});

describe('email isolation', () => {
  it('payment completes while the mail server hangs forever, and the order stays paid', async () => {
    const mailer = new FakeMailer();
    let sendStarted = false;
    let release: (error: Error) => void = () => undefined;
    // Hangs until the test ends (in production the SMTP timeouts end it), holding its DB connection.
    mailer.behaviour = () => {
      sendStarted = true;
      return new Promise<void>((_resolve, reject) => {
        release = reject;
      });
    };
    const worker = createBoss({
      connectionString: t.databaseUrl,
      role: 'worker',
      onError: () => undefined,
    });
    await worker.start();
    await startWorker({
      db: t.database.db,
      boss: worker,
      log: pino({ level: 'silent' }),
      mailer,
      pollingIntervalSeconds: 0.5,
    });
    try {
      const order = (
        await placeOrder(t.app, { email: 'charlie@example.com', items: mug(1) })
      ).json<{ id: string }>();
      const payment = await payOrder(t.app, order.id);
      expect(payment.statusCode).toBe(201);
      expect(payment.json<PaymentAttemptResponse>().order).toMatchObject({
        orderStatus: 'confirmed',
        paymentStatus: 'paid',
        confirmationEmail: { status: 'pending', sentAt: null },
      });
      await expect.poll(() => sendStarted, { timeout: 10_000 }).toBe(true);
      expect(await orderRow(t.database.pool, order.id)).toMatchObject({
        payment_status: 'paid',
        order_status: 'confirmed',
      });
    } finally {
      release(new Error('test finished'));
      await worker.stop({ graceful: false });
    }
  });

  it('an SMTP server that accepts the connection but never answers fails the attempt within the timeout', async () => {
    const silent: Server = createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const address = silent.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const mailer = createSmtpMailer({
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: address.port,
      SMTP_FROM: 'Fena Orders <orders@fena.test>',
      SMTP_TIMEOUT_MS: 300,
      SMTP_SEND_DEADLINE_MS: 30_000,
    });
    const started = Date.now();
    try {
      await expect(
        mailer.send({
          to: 'x@example.com',
          subject: 's',
          text: 't',
          html: 'h',
          messageId: '<m@fena-orders.local>',
        }),
      ).rejects.toMatchObject({ code: 'ETIMEDOUT' });
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      mailer.close();
      silent.close();
    }
  });

  it('a server that answers every command slowly (never idle) is cut off by the total send deadline', async () => {
    // Each reply comes 150 ms after the command: under the 1 s inactivity limit, but a whole
    // message takes ~6 replies, past the 400 ms deadline.
    const sockets = new Set<Socket>();
    const slow: Server = createServer((socket) => {
      sockets.add(socket);
      let inData = false;
      const reply = (line: string) =>
        setTimeout(() => socket.writable && socket.write(line + '\r\n'), 150);
      reply('220 slow.test ESMTP');
      socket.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString().split('\r\n').filter(Boolean)) {
          if (inData) {
            if (line === '.') {
              inData = false;
              reply('250 queued');
            }
          } else if (line.startsWith('DATA')) {
            inData = true;
            reply('354 go ahead');
          } else reply('250 ok');
        }
      });
    });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
    const address = slow.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const mailer = createSmtpMailer({
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: address.port,
      SMTP_FROM: 'Fena Orders <orders@fena.test>',
      SMTP_TIMEOUT_MS: 1_000,
      SMTP_SEND_DEADLINE_MS: 400,
    });
    const started = Date.now();
    try {
      await expect(
        mailer.send({
          to: 'x@example.com',
          subject: 's',
          text: 't',
          html: 'h',
          messageId: '<m@fena-orders.local>',
        }),
      ).rejects.toMatchObject({ name: expect.stringMatching(/Abort|Timeout/) as unknown });
      expect(Date.now() - started).toBeLessThan(1_000);
      // The connection itself is closed, not left running in the background.
      await expect
        .poll(() => [...sockets].every((socket) => socket.closed), { timeout: 2_000 })
        .toBe(true);
    } finally {
      mailer.close();
      for (const socket of sockets) socket.destroy();
      slow.close();
    }
  });

  it('a worker process sends at most one email at a time', async () => {
    const mailer = new FakeMailer();
    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;
    mailer.behaviour = async () => {
      started += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 200));
      inFlight -= 1;
    };
    for (const email of ['alice@example.com', 'ben@example.com', 'aoife@example.com']) {
      const order = (await placeOrder(t.app, { email, items: mug(1) })).json<{ id: string }>();
      expect((await payOrder(t.app, order.id)).statusCode).toBe(201);
    }
    const worker = createBoss({
      connectionString: t.databaseUrl,
      role: 'worker',
      onError: () => undefined,
    });
    await worker.start();
    await startWorker({
      db: t.database.db,
      boss: worker,
      log: pino({ level: 'silent' }),
      mailer,
      pollingIntervalSeconds: 0.5,
    });
    try {
      await expect.poll(() => mailer.sent.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
      expect(started).toBeGreaterThanOrEqual(3);
      expect(maxInFlight).toBe(1);
    } finally {
      await worker.stop({ graceful: false });
    }
  });
});
