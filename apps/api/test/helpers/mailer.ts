import { Writable } from 'node:stream';

import { pino, type Logger } from 'pino';

import type { Mailer, OutgoingEmail } from '../../src/modules/notifications/mailer.js';

/** A mailer whose behaviour each test controls. Records every accepted email. */
export class FakeMailer implements Mailer {
  readonly sent: OutgoingEmail[] = [];
  behaviour: (email: OutgoingEmail) => Promise<void> = () => Promise.resolve();

  async send(email: OutgoingEmail): Promise<void> {
    await this.behaviour(email);
    this.sent.push(email);
  }

  close(): void {
    // nothing to release
  }
}

/** A JSON logger whose output lines are kept for assertions (e.g. no personal data). */
export function captureLogs(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  return { log: pino({ level: 'debug' }, stream), lines };
}
