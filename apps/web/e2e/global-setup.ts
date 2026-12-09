import { type ChildProcess, spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer, Wait } from 'testcontainers';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const apiDir = `${repoRoot}apps/api`;
const webDir = `${repoRoot}apps/web`;
const logDir = `${webDir}/test-results-stack`;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port);
        else reject(new Error('no port'));
      });
    });
  });
}

/** Polls `check` until it returns true; fails with the log tail after `timeoutMs`. */
async function waitFor(
  what: string,
  check: () => Promise<boolean>,
  log: string,
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const tail = readFileSync(log, 'utf8').split('\n').slice(-30).join('\n');
  throw new Error(`${what} did not become ready:\n${tail}`);
}

function start(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const out = createWriteStream(`${logDir}/${name}.log`);
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  return child;
}

async function run(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = start(name, args, cwd, env);
  const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
  if (code !== 0) throw new Error(`${name} exited with ${String(code)}; see ${logDir}/${name}.log`);
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await exited;
}

export default async function globalSetup() {
  mkdirSync(logDir, { recursive: true });

  const [postgres, mailpit] = await Promise.all([
    new PostgreSqlContainer('postgres:17-alpine').start(),
    new GenericContainer('axllent/mailpit:v1.29')
      .withEnvironment({ MP_ENABLE_CHAOS: 'true' })
      .withExposedPorts(1025, 8025)
      .withWaitStrategy(Wait.forHttp('/readyz', 8025))
      .start(),
  ]);
  const [apiPort, webPort] = await Promise.all([freePort(), freePort()]);

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: String(apiPort),
    LOG_LEVEL: 'info',
    DATABASE_URL: postgres.getConnectionUri(),
    RATE_LIMIT_MAX: '100000',
    SMTP_HOST: mailpit.getHost(),
    SMTP_PORT: String(mailpit.getMappedPort(1025)),
    // Short retries so the email failure/recovery journey completes in seconds.
    EMAIL_RETRY_LIMIT: '20',
    EMAIL_RETRY_DELAY_SECONDS: '1',
    EMAIL_RETRY_DELAY_MAX_SECONDS: '2',
  };

  await run('migrate', ['dist/migrate.js', '--seed'], apiDir, env);
  const api = start('api', ['dist/api.js'], apiDir, env);
  const worker = start('worker', ['dist/worker.js'], apiDir, env);
  const web = start(
    'web',
    [
      `${repoRoot}node_modules/vite/bin/vite.js`,
      'preview',
      '--host',
      '127.0.0.1',
      '--port',
      String(webPort),
      '--strictPort',
    ],
    webDir,
    { ...env, NODE_ENV: 'production' },
  );
  const baseUrl = `http://127.0.0.1:${String(webPort)}`;

  const teardown = async () => {
    await Promise.all([stop(web), stop(worker), stop(api)]);
    await Promise.all([postgres.stop(), mailpit.stop()]);
  };
  try {
    await waitFor(
      'API',
      async () => (await fetch(`http://127.0.0.1:${String(apiPort)}/health/ready`)).ok,
      `${logDir}/api.log`,
    );
    await waitFor(
      'worker',
      () =>
        Promise.resolve(readFileSync(`${logDir}/worker.log`, 'utf8').includes('worker started')),
      `${logDir}/worker.log`,
    );
    await waitFor(
      'web',
      async () => (await fetch(`${baseUrl}/api/products`)).ok,
      `${logDir}/web.log`,
    );
  } catch (error) {
    await teardown();
    throw error;
  }

  process.env.E2E_BASE_URL = baseUrl;
  process.env.E2E_DATABASE_URL = postgres.getConnectionUri();
  process.env.E2E_MAILPIT_API = `http://${mailpit.getHost()}:${String(mailpit.getMappedPort(8025))}/api/v1`;
  return teardown;
}
