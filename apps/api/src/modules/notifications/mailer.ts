import nodemailer from 'nodemailer';

import type { Config } from '../../config.js';

export interface OutgoingEmail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  /** Stable per notification, so a duplicate delivery is recognisable as the same message. */
  readonly messageId: string;
}

export interface Mailer {
  send(email: OutgoingEmail): Promise<void>;
  close(): void;
}

export type MailerConfig = Pick<
  Config,
  'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_FROM' | 'SMTP_TIMEOUT_MS' | 'SMTP_SEND_DEADLINE_MS'
>;

/**
 * SMTP via nodemailer, with two kinds of limit:
 * - inactivity timeouts (SMTP_TIMEOUT_MS): connect, server greeting, and socket idle, each. They
 *   catch a dead or silent server, but not one that keeps answering slowly;
 * - a total deadline per send (SMTP_SEND_DEADLINE_MS): an AbortSignal on which nodemailer closes
 *   the connection, so the attempt really ends (no SMTP exchange continues in the background).
 * The deadline also bounds how long the worker holds the notification row lock and its DB
 * connection (send-notification.ts). Local Mailpit needs no TLS or auth; production would set both.
 */
export function createSmtpMailer(config: MailerConfig): Mailer {
  const transport = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: false,
    connectionTimeout: config.SMTP_TIMEOUT_MS,
    greetingTimeout: config.SMTP_TIMEOUT_MS,
    socketTimeout: config.SMTP_TIMEOUT_MS,
    dnsTimeout: config.SMTP_TIMEOUT_MS,
  });
  return {
    async send(email) {
      await transport.sendMail({
        from: config.SMTP_FROM,
        ...email,
        signal: AbortSignal.timeout(config.SMTP_SEND_DEADLINE_MS),
      });
    },
    close() {
      transport.close();
    },
  };
}
