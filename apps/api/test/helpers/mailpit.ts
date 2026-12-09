import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';

export interface MailpitMessage {
  readonly ID: string;
  readonly MessageID: string;
  readonly Subject: string;
  readonly To: readonly { Address: string }[];
}

export interface Mailpit {
  readonly smtpHost: string;
  readonly smtpPort: number;
  messages(): Promise<MailpitMessage[]>;
  text(id: string): Promise<{ Text: string; HTML: string }>;
  /** Makes the SMTP server reject every recipient with a temporary 451 error (or stop doing so). */
  failRecipients(enabled: boolean): Promise<void>;
  stop(): Promise<void>;
}

/** A real Mailpit SMTP server (same image as docker-compose), with its fault injection enabled. */
export async function startMailpit(): Promise<Mailpit> {
  const container: StartedTestContainer = await new GenericContainer('axllent/mailpit:v1.29')
    .withEnvironment({ MP_ENABLE_CHAOS: 'true' })
    .withExposedPorts(1025, 8025)
    .withWaitStrategy(Wait.forHttp('/readyz', 8025))
    .start();
  const api = `http://${container.getHost()}:${String(container.getMappedPort(8025))}/api/v1`;
  const json = async <T>(path: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(api + path, init);
    if (!response.ok) throw new Error(`Mailpit ${path}: ${String(response.status)}`);
    return (await response.json()) as T;
  };
  return {
    smtpHost: container.getHost(),
    smtpPort: container.getMappedPort(1025),
    async messages() {
      return (await json<{ messages: MailpitMessage[] }>('/messages?limit=500')).messages;
    },
    text: (id) => json(`/message/${id}`),
    async failRecipients(enabled) {
      await json('/chaos', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ Recipient: { ErrorCode: 451, Probability: enabled ? 100 : 0 } }),
      });
    },
    async stop() {
      await container.stop();
    },
  };
}
