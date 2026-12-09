# Production readiness

What already holds in a multi-instance deployment, and what would have to be added before
launch. Nothing here has been deployed.

## Scaling

**API.** Stateless: orders, idempotency keys and jobs all live in PostgreSQL, so any instance
can serve any request, including the retry of a request another instance started. Run N
replicas behind a load balancer, with PgBouncer (transaction pooling) in front of PostgreSQL.
The in-memory rate limiter is the exception; it must move to the edge or a shared store.

**Worker.** Scales independently of the API. pg-boss fetches jobs with `SKIP LOCKED`, so
workers never take the same job, and it runs each schedule (sweeper, key cleanup) once
cluster-wide. Every handler is idempotent, so duplicate delivery is harmless. Workers need
direct or session-pooled connections, because pg-boss keeps a session-pinned `LISTEN`
connection and uses transaction-scoped advisory locks. Budget connections as: pool size per
process, plus one connection per in-flight email (one per worker process, see below).

**Database.** The expected bottleneck is row contention on popular products during checkout,
not throughput. Next steps, in order: load-test order creation; archive old orders and
completed jobs; read replica for order history; move the queue to a dedicated broker only if
job traffic competes with order traffic (consumers are already idempotent, so only the
transport changes).

## Crash recovery and failure handling

- A transaction that does not commit leaves nothing behind: no order, no reserved stock, no
  idempotency key, **no job**. Clients retry with the same Idempotency-Key.
- A job whose worker dies stays active until its 60 s expiry. pg-boss's supervisor then
  retries it on its next pass (every 60 s by default), so recovery takes 60–120 s plus the
  retry delay. This was measured in a test with shortened intervals.
- On `SIGTERM` the worker stops taking jobs and waits up to 30 s for running ones; the API
  stops accepting requests and finishes in-flight ones.
- Expiry does not depend on the worker being up: payments after the deadline are refused in
  the payment transaction, and overdue orders are expired when workers return.
- Email and refund failures retry with exponential backoff and end in dead-letter handlers
  that record a final state the UI shows. Email failure never affects the order.

### Simulated providers: what they do not cover

- **Payments** are recorded synchronously from the customer's chosen outcome. A real provider
  needs a hosted payment step and **signed, idempotent webhooks** driving the same transition
  function, plus a policy for a payment that succeeds at the provider after the order expired
  here (refund automatically, or accept it if stock is still available: a business decision).
- **Refunds** go to a table that behaves like an external idempotent API (a repeated call
  returns the recorded outcome; a key can be voided). In the running app it always succeeds;
  declines and outages are injected only in tests. A real integration also needs refund
  webhooks and a periodic reconciliation of provider records against orders.

### Email: duplicate window and connection trade-off

How delivery works, and why it is at least once, is in [DECISIONS.md](DECISIONS.md#email-delivery).
For production:

- **Duplicate window.** A crash after the SMTP server accepts a message but before `sent`
  commits produces a second copy with the same `Message-ID`. A provider API with idempotency
  keys would narrow this window; SMTP cannot close it.
- **Connections.** Each in-flight email holds a database connection and an open transaction
  for up to the 30 s send deadline. Long transactions delay vacuum, and a lower
  `idle_in_transaction_session_timeout` would abort them. Size the pool for one connection
  per worker process for email. At higher volume, claim the row in a short transaction with a
  lease, send outside any transaction, and record the result in a second short transaction.

## Observability

Today: structured JSON logs (pino) that carry ids only, with email addresses, names and
request bodies redacted (tested); `GET /health/live` and `GET /health/ready` (database check);
notification and refund attempt counts and last errors stored on their rows.

Needed:

- Metrics: request rate, latency and errors per route; queue depth and oldest job age per
  queue; dead-letter queue size; **expiry lag** (`now - expires_at` for orders still unpaid);
  email and refund failure rates.
- Alerts: anything in a dead-letter queue, a refund stuck in `requested`, expiry lag above
  two minutes, 5xx rate.
- Tracing (OpenTelemetry) from the HTTP request through the job it enqueued, and error
  tracking.

## Security

What is in place and what launch requires: [SECURITY.md](../SECURITY.md).

## Deployment

Container images for the API, worker and a one-off migrate job; the web app as static files.
Migrations run as a separate step before new code starts, written as expand/contract so old
and new versions can run side by side. Managed PostgreSQL with backups and point-in-time
recovery. A real email provider with SPF/DKIM/DMARC and bounce handling. VAT rates confirmed
by finance; sequential invoice numbering if invoices are issued.

## Dependencies

Direct dependencies are pinned exactly and installed with `npm ci` from the committed lockfile.
`npm audit --omit=dev` (production dependencies) reports **0 vulnerabilities**, and CI fails on
any high-severity production finding.

The full audit reports **7 moderate advisories, all in development and test tooling**, through
one chain: `testcontainers` → `archiver` → `archiver-utils` / `zip-stream` → `glob` →
`minimatch` (glob: GHSA-3g3m-2fjr-6pw4, GHSA-c6wh-w8c3-cv3g; minimatch: GHSA-g3hv-75wg-m249,
GHSA-c859-jr93-m5j4). The seven entries are the packages in that chain, including
`@testcontainers/postgresql`. Testcontainers runs only in tests and archives no untrusted
paths. npm's only remedy is a major downgrade to Testcontainers 10, which is accepted as worse
than the advisories. Re-check when Testcontainers updates `archiver`.
